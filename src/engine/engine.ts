import { existsSync } from "node:fs";
import type { Project } from "../config.js";
import { loadRecipe } from "../recipe.js";
import { isOn } from "../flags.js";
import type { TriggeredTicket } from "../forge/types.js";
import { effectivePriority, labelPriority, priorityFromLabels, priorityRank, skipsReviewQueue } from "../priority.js";
import { renderNotice } from "../render.js";
import { backlogPlacement, isFirstImplement, outsideWindowText, pinnedText, placeFromBacklog, plannedAfterText, appendToOrder, windowLimited } from "../plan/order.js";
import { formatHm, windowState } from "../plan/window.js";
import {
  type HeartbeatJob,
  type Job,
  type JobState,
  PLAN_REASONS,
  type PlanReason,
  planIsSet,
  type Priority,
  type ProductionPlan,
  type QueuedReason,
  TERMINAL_STATES,
  WAITING_STATES,
} from "../store/types.js";
import { cleanupJob } from "./cleanup.js";
import { AgentFailedError, Ctx, type EngineDeps, isTransientFailure, TRANSIENT_RETRY_MS, USAGE_LIMIT_MAX_HELD_MS, UsageLimitError, usageLimitHoldUntil, usageLimitNote } from "./ctx.js";
import { handleChangeRequest, handleTicketComments } from "./human.js";
import { mergeQueuePass } from "./merge-queue.js";
import { findOverlap, type Holder, isHolder, isOverlapNote, OVERLAP_HELD_EVENT, overlapHoldStart, overlapNote, plannedFiles } from "./overlap.js";
import { nextAgentKey, STATIONS } from "./stations.js";
import { watchSplitParents } from "./split-gate.js";
import { sweep } from "./sweep.js";
import { jobTicket, syncTicketStatus } from "./ticket-status.js";

export type { EngineDeps } from "./ctx.js";

/** Later stages first: finishing work beats starting work. Repairs jump the queue. */
const STAGE_PRIORITY: Partial<Record<JobState, number>> = {
  shipping: 0,
  reviewing: 1,
  verifying: 2,
  implementing: 3,
  planning: 4,
  reproducing: 5,
  grilling: 6,
};

const HELD_QUEUE = "held: review queue full";

/** A job that passed the overlap check (flag `overlap_hold`): its planned files, and an override after the maximum wait. */
interface OverlapAdmit {
  job: Job;
  files: string[] | null;
  override: { holder: string; files: string[] } | null;
}
const HELD_USAGE_LIMIT = "held: usage limit";

/** Readable texts for the `held` event (flag `factory_activity`); `dependency` names the job. */
const REASON_TEXT: Record<Exclude<QueuedReason, "dependency" | PlanReason>, string> = {
  global_limit: "concurrency limit (max_concurrent_jobs)",
  project_limit: "project concurrency limit",
  budget: "monthly budget reached",
  review_queue: "review queue full",
  usage_limit: "the agent's usage limit is reached",
  file_overlap: "another started job plans to change the same files",
  priority: "waiting behind a job of higher priority",
};

/** The sweep of orphan files runs on the first tick and then once an hour (ticket #25). */
const SWEEP_INTERVAL_MS = 60 * 60 * 1000;

/**
 * How often tick() runs the stall check while station runs are in progress (flag `factory_activity`).
 * The check reads one job per running station, so a short interval is cheap, and the alarm comes
 * within seconds of the stall limit.
 */
const STALL_CHECK_INTERVAL_MS = 1_000;

export function priority(job: Job): number {
  const stage = STAGE_PRIORITY[job.state] ?? 9;
  return job.repair_attempts > 0 ? stage - 10 : stage;
}

/**
 * The job state machine and scheduler (ADR-0008, ADR-0014). Each tick: intake, human input for
 * waiting jobs, then at most one station run per runnable job, in parallel within the global
 * and per-project caps, then a merge-queue pass per project.
 */
export class Engine {
  readonly ctx: Ctx;
  private readonly ignoredTriggers = new Set<string>();
  private readonly running = new Map<string, number>();
  private readonly stalled = new Set<string>();
  private lastSweep: number | undefined;
  /** Station runs in progress, for the heartbeat (flag `factory_activity`). */
  private readonly activity = new Map<string, HeartbeatJob>();
  /** When the last tick of this process ended (flag `factory_activity`). */
  lastTickAt: string | null = null;
  /** Awaited at the end of each tick (flag `factory_activity`); the heartbeat writer sets it. */
  afterTick?: () => Promise<void>;
  private draining = false;
  private onDrained: (() => void) | null = null;

  constructor(readonly deps: EngineDeps) {
    this.ctx = new Ctx(deps);
  }

  private get log() {
    return this.ctx.log;
  }

  /** Returns how many jobs made progress. */
  async tick(): Promise<number> {
    let progress = 0;
    const { config, store } = this.deps;
    for (const project of config.projects) {
      try {
        progress += await this.intake(project);
      } catch (e) {
        this.log(`[${project.id}] intake failed: ${(e as Error).message}`);
      }
    }

    // Human input first: cheap, and it unblocks work.
    for (const job of await store.listJobs({ activeOnly: true })) {
      if (!WAITING_STATES.includes(job.state) || job.state === "queued_for_merge" || this.running.has(job.id)) continue;
      if (await this.guard(job, () => (job.state === "in_review" ? handleChangeRequest(this.ctx, job) : handleTicketComments(this.ctx, job)))) progress++;
    }
    if (isOn("sub_issues")) {
      try {
        progress += await watchSplitParents(this.ctx, this.running);
      } catch (e) {
        this.log(`split parent watch failed: ${(e as Error).message}`);
      }
    }

    // Station runs, scheduled within caps.
    const runnable = await this.runnable();
    const timer = isOn("factory_activity") ? this.stallTimer() : undefined;
    try {
      progress += (await Promise.all(runnable.map((job) => this.runStation(job)))).filter(Boolean).length;
    } finally {
      if (timer) clearInterval(timer);
    }

    for (const project of config.projects) {
      try {
        progress += await mergeQueuePass(this.ctx, project);
      } catch (e) {
        this.log(`[${project.id}] merge queue failed: ${(e as Error).message}`);
      }
    }
    await this.watchdog();
    await this.cleanup();
    await this.maybeSweep();
    if (isOn("factory_activity")) {
      this.lastTickAt = new Date().toISOString();
      await this.afterTick?.();
    }
    return progress;
  }

  /** Sweep data_dir on the first tick and then once an hour. */
  private async maybeSweep(): Promise<void> {
    const now = Date.now();
    if (this.lastSweep !== undefined && now - this.lastSweep < SWEEP_INTERVAL_MS) return;
    this.lastSweep = now;
    try {
      await sweep(this.ctx, { running: new Set(this.running.keys()), now: new Date(now) });
    } catch (e) {
      this.log(`sweep failed: ${(e as Error).message}`);
    }
  }

  /** The station runs in progress in this process (flag `factory_activity`). */
  activeRuns(): HeartbeatJob[] {
    return [...this.activity.values()].map((r) => ({ ...r }));
  }

  /** Remove the files of terminal jobs that no station uses any more. Not progress. */
  private async cleanup(): Promise<void> {
    for (const job of await this.deps.store.listJobs({ states: [...TERMINAL_STATES] })) {
      if (this.running.has(job.id) || job.cleaned_at) continue;
      try {
        await cleanupJob(this.ctx, job);
      } catch (e) {
        this.log(`[${job.id}] cleanup failed: ${(e as Error).message}`);
      }
    }
  }

  /** Tick until nothing moves (used by `run --once` and tests). */
  async runUntilIdle(maxTicks = 100): Promise<number> {
    for (let i = 1; i <= maxTicks; i++) {
      if ((await this.tick()) === 0) return i;
    }
    return maxTicks;
  }

  /**
   * Restart support: start no new station runs, and call onDrained once no station run is in
   * progress (at once, or when the last one finishes).
   */
  drainForRestart(onDrained: () => void): void {
    this.draining = true;
    this.onDrained = onDrained;
    this.checkDrained();
  }

  private checkDrained(): void {
    if (!this.onDrained || this.running.size > 0) return;
    const done = this.onDrained;
    this.onDrained = null;
    done();
  }

  // ── scheduling ─────────────────────────────────────────────────────────────

  async runnable(): Promise<Job[]> {
    if (this.draining) return [];
    const { config, store } = this.deps;
    const all = await store.listJobs({ activeOnly: true });
    const byId = new Map((await store.listJobs()).map((j) => [j.id, j]));
    // With `factory_activity` on, dependency-blocked jobs stay candidates so they get a reason.
    const reasons = isOn("factory_activity");
    const nowIso = new Date().toISOString();
    // Flag `ticket_priority`: the effective priority of each job, computed once per tick.
    const effective = isOn("ticket_priority") ? this.effectivePriorities(all) : null;
    const rank = (j: Job) => (effective ? priorityRank(effective.get(j.id)!) : 0);
    let candidates = all
      .filter((j) => STATIONS[j.state] && !this.running.has(j.id))
      .filter((j) => !j.retry_at || j.retry_at <= nowIso)
      .filter((j) => reasons || plansEarly(j) || j.depends_on.every((d) => byId.get(d)?.state === "merged"))
      .sort((a, b) => rank(a) - rank(b) || priority(a) - priority(b) || a.created_at.localeCompare(b.created_at));
    const plans = isOn("production_plan") ? await this.loadPlans() : new Map<string, ProductionPlan>();
    if (plans.size) candidates = await this.applyPlans(candidates, plans);
    const perProject = new Map<string, number>();
    for (const id of this.running.keys()) {
      const p = byId.get(id)?.project_id;
      if (p) perProject.set(p, (perProject.get(p) ?? 0) + 1);
    }
    let global = this.running.size;
    const picked: Job[] = [];
    // Usage-limit holds, by driver name, from the stored jobs: they pause every run with that driver.
    const now = new Date().toISOString();
    const holds = new Map<string, string>();
    for (const j of all) {
      const until = j.usage_limit_until;
      if (!until || until <= now) continue;
      const driver = this.driverName(j);
      if (driver && (holds.get(driver) ?? "") < until) holds.set(driver, until);
    }
    // Review-queue cap: change requests waiting for humans, plus work already past its first
    // Implement run, count against the cap; new implementation work waits.
    const inFlight = new Map<string, number>();
    for (const j of all) {
      const past = ["in_review", "shipping", "reviewing", "verifying"].includes(j.state) || (j.state === "implementing" && j.implement_runs > 0);
      if (past) inFlight.set(j.project_id, (inFlight.get(j.project_id) ?? 0) + 1);
    }
    // Overlap holds (flag `overlap_hold`): jobs past their first Implement run, with their planned files.
    const overlap = isOn("overlap_hold") ? this.overlapHolders(all) : null;
    if (reasons) return this.pickWithReasons(candidates, byId, perProject, inFlight, global, holds, plans, overlap, effective);
    for (let job of candidates) {
      if (global >= config.max_concurrent_jobs) break;
      const project = this.ctx.project(job);
      const n = perProject.get(project.id) ?? 0;
      if (n >= project.limits.max_concurrent) continue;
      if (!(await this.withinBudget(project, job))) continue;
      if (holds.size) {
        const driver = this.driverName(job);
        const until = driver ? holds.get(driver) : undefined;
        if (until) {
          const note = usageLimitNote(until);
          if (job.note !== note) {
            await store.updateJob(job.id, { note, ...(isOn("factory_activity") ? { queued_reason: "usage_limit" as const } : {}) });
          }
          continue;
        }
      }
      if (job.note?.startsWith(HELD_USAGE_LIMIT) || job.usage_limit_until) {
        const clear = job.note?.startsWith(HELD_USAGE_LIMIT) ? { note: null, ...(isOn("factory_activity") ? { queued_reason: null } : {}) } : {};
        job = await store.updateJob(job.id, { usage_limit_until: null, ...clear });
      }
      let admit: OverlapAdmit | null = null;
      if (overlap) {
        admit = await this.overlapCheck(job, overlap, false);
        if (!admit) continue;
        job = admit.job;
      }
      if (job.state === "implementing" && job.implement_runs === 0) {
        const busy = inFlight.get(project.id) ?? 0;
        if (busy >= project.limits.review_queue_cap && !(effective && skipsReviewQueue(job))) {
          if (job.note !== HELD_QUEUE) {
            await store.updateJob(job.id, { note: HELD_QUEUE });
            await this.ctx.event(job, "held", { reason: "review queue full", in_flight: busy });
          }
          continue;
        }
        inFlight.set(project.id, busy + 1);
        if (job.note === HELD_QUEUE) await store.updateJob(job.id, { note: null });
      }
      if (plans.size) await this.setPlanHold(job, null);
      if (overlap && admit) job = await this.overlapAdmitted(admit, overlap);
      picked.push(job);
      perProject.set(project.id, n + 1);
      global++;
    }
    return picked;
  }

  /** The effective priority of each job by id (flag `ticket_priority`), with the project's aging limit. */
  private effectivePriorities(jobs: readonly Job[]): Map<string, Priority> {
    const now = this.now();
    return new Map(jobs.map((j) => [j.id, effectivePriority(j, now, this.ctx.project(j).limits.priority_aging_minutes ?? null)]));
  }

  /** The name of the driver for the job's next station run, or null when it runs no agent. */
  private driverName(job: Job): string | null {
    const key = nextAgentKey(this.ctx, job);
    return key ? this.deps.driver(this.ctx.project(job), key).name : null;
  }

  // ── production plan (flag `production_plan`) ────────────────────────────────

  private now(): Date {
    return this.deps.now?.() ?? new Date();
  }

  /** The plans that are set (D13); a project with no plan set is not in the map. */
  private async loadPlans(): Promise<Map<string, ProductionPlan>> {
    const plans = new Map<string, ProductionPlan>();
    for (const project of this.deps.config.projects) {
      const plan = await this.deps.store.getPlan(project.id);
      if (planIsSet(plan)) plans.set(project.id, plan);
    }
    return plans;
  }

  /**
   * Apply the plan checks (D6, D8, D12, D15). Window and pin holds drop out of the candidates with
   * a reason. First implement runs take the plan order, in the slots they already hold in the stage order.
   */
  private async applyPlans(candidates: Job[], plans: ReadonlyMap<string, ProductionPlan>): Promise<Job[]> {
    const now = this.now();
    const kept: Job[] = [];
    for (const job of candidates) {
      const plan = plans.get(job.project_id);
      if (!plan) {
        kept.push(job);
        continue;
      }
      const tz = this.ctx.project(job).timezone;
      const state = windowState(plan, tz, now);
      if (windowLimited(job) && !state.open) {
        await this.setPlanHold(job, "window", outsideWindowText(state.opensAt ? formatHm(state.opensAt, tz) : "later"));
        continue;
      }
      const pin = plan.pins[job.id];
      if (pin && isFirstImplement(job) && Date.parse(pin) > now.getTime()) {
        await this.setPlanHold(job, "pin", pinnedText(formatHm(new Date(pin), tz)));
        continue;
      }
      kept.push(job);
    }
    for (const [projectId, plan] of plans) {
      if (!plan.order.length) continue;
      const slots = kept.flatMap((j, i) => (j.project_id === projectId && isFirstImplement(j) ? [i] : []));
      const rank = (j: Job) => {
        const at = plan.order.indexOf(j.id);
        return at < 0 ? plan.order.length : at;
      };
      const sorted = slots.map((i) => kept[i]!).sort((a, b) => rank(a) - rank(b));
      slots.forEach((slot, k) => (kept[slot] = sorted[k]!));
    }
    return kept;
  }

  /** New tickets land at the end of a non-empty order (D1), or where an operator placed the backlog issue. */
  private async addToPlan(job: Job): Promise<void> {
    if (!isOn("production_plan")) return;
    const plan = await this.deps.store.getPlan(job.project_id);
    const next = backlogPlacement(plan, job.ticket_number) ? placeFromBacklog(plan, job) : appendToOrder(plan, job.id);
    if (next !== plan) await this.deps.store.savePlan(next);
  }

  /** Store a plan hold (or clear one) with its readable text and one `held` event per new hold. */
  private async setPlanHold(job: Job, reason: PlanReason | null, text: string | null = null): Promise<void> {
    const current = job.queued_reason ?? null;
    if (reason === null) {
      if (current && PLAN_REASONS.includes(current)) await this.deps.store.updateJob(job.id, { queued_reason: null, queued_text: null });
      return;
    }
    if (current === reason && (job.queued_text ?? null) === text) return;
    await this.deps.store.updateJob(job.id, { queued_reason: reason, queued_text: text });
    await this.ctx.event(job, "held", { reason, text });
  }

  /**
   * The scheduler pass with `factory_activity` on (D4). Each skipped candidate gets the first
   * reason that blocks it, in this order: dependency, global_limit, project_limit, budget,
   * usage_limit, review_queue. After the global limit is hit, no more jobs start, but every remaining
   * candidate still gets a reason. Only a usage-limit hold writes `note`, which names the reset time.
   */
  private async pickWithReasons(
    candidates: Job[],
    byId: ReadonlyMap<string, Job>,
    perProject: Map<string, number>,
    inFlight: Map<string, number>,
    global: number,
    holds: ReadonlyMap<string, string>,
    plans: ReadonlyMap<string, ProductionPlan> = new Map(),
    overlap: Holder[] | null = null,
    effective: ReadonlyMap<string, Priority> | null = null,
  ): Promise<Job[]> {
    const { config, store } = this.deps;
    const picked: Job[] = [];
    const heldInOrder = new Map<string, string>();
    /** AC-15: a first implement run held by a limit names the queued job before it in the plan order. */
    const hold = async (job: Job, reason: QueuedReason, details: Record<string, unknown>) => {
      const before = plans.get(job.project_id)?.order.includes(job.id) && isFirstImplement(job) ? heldInOrder.get(job.project_id) : undefined;
      if (isFirstImplement(job) && plans.get(job.project_id)?.order.includes(job.id) && !before) heldInOrder.set(job.project_id, job.id);
      if (before) return this.setPlanHold(job, "plan_order", plannedAfterText(before));
      return this.setQueuedReason(job, reason, details);
    };
    /** Flag `ticket_priority` (D8): a limit that blocks a job behind a job of higher effective priority picked in this tick gives `priority`. */
    const limitHold = async (job: Job, reason: "global_limit" | "project_limit", details: Record<string, unknown>) => {
      const mine = effective?.get(job.id);
      if (!effective || !mine) return hold(job, reason, details);
      const higher = (p: Job) => priorityRank(effective.get(p.id)!) < priorityRank(mine);
      const ahead = picked.find((p) => (reason === "global_limit" || p.project_id === job.project_id) && higher(p));
      if (!ahead) return hold(job, reason, details);
      return hold(job, "priority", { text: `waiting behind ${ahead.id} (${effective.get(ahead.id)})`, behind: ahead.id });
    };
    for (let job of candidates) {
      const dep = plansEarly(job) ? undefined : job.depends_on.find((d) => byId.get(d)?.state !== "merged");
      if (dep !== undefined) {
        await this.setQueuedReason(job, "dependency", { text: `waiting for ${dep} to merge`, depends_on: dep });
        continue;
      }
      if (global >= config.max_concurrent_jobs) {
        await limitHold(job, "global_limit", { max_concurrent_jobs: config.max_concurrent_jobs });
        continue;
      }
      const project = this.ctx.project(job);
      const n = perProject.get(project.id) ?? 0;
      if (n >= project.limits.max_concurrent) {
        await limitHold(job, "project_limit", { max_concurrent: project.limits.max_concurrent });
        continue;
      }
      const over = await this.budgetReached(project, job);
      if (over) {
        await this.setQueuedReason(job, "budget", over);
        continue;
      }
      const driver = holds.size ? this.driverName(job) : null;
      const until = driver ? holds.get(driver) : undefined;
      if (until) {
        const note = usageLimitNote(until);
        if (job.note !== note) job = await store.updateJob(job.id, { note });
        await this.setQueuedReason(job, "usage_limit", { until });
        continue;
      }
      if (job.note?.startsWith(HELD_USAGE_LIMIT) || job.usage_limit_until) {
        job = await store.updateJob(job.id, { usage_limit_until: null, ...(job.note?.startsWith(HELD_USAGE_LIMIT) ? { note: null } : {}) });
      }
      let admit: OverlapAdmit | null = null;
      if (overlap) {
        admit = await this.overlapCheck(job, overlap, true);
        if (!admit) continue;
        job = admit.job;
      }
      if (job.state === "implementing" && job.implement_runs === 0) {
        const busy = inFlight.get(project.id) ?? 0;
        if (busy >= project.limits.review_queue_cap && !(effective && skipsReviewQueue(job))) {
          await hold(job, "review_queue", { in_flight: busy });
          continue;
        }
        inFlight.set(project.id, busy + 1);
        if (job.note === HELD_QUEUE) await store.updateJob(job.id, { note: null });
      }
      await this.setQueuedReason(job, null);
      if (overlap && admit) job = await this.overlapAdmitted(admit, overlap);
      picked.push(job);
      perProject.set(project.id, n + 1);
      global++;
    }
    return picked;
  }

  /** The jobs that can hold others for an overlap at the start of a tick, with their planned files (flag `overlap_hold`). */
  private overlapHolders(active: readonly Job[]): Holder[] {
    const holders: Holder[] = [];
    for (const job of active) {
      if (job.implement_runs <= 0) continue;
      const files = plannedFiles(this.ctx, job);
      if (files) holders.push({ job, files });
    }
    return holders;
  }

  /**
   * The overlap check (flag `overlap_hold`) for a job before its first Implement run. Returns null
   * when another started job of the same project plans to change the same files, outside the
   * shared files of the job's worktree recipe: the job gets the note "waits for <id>: both change
   * <file>" and one hold event (`held` with `reasons`, `overlap_held` without). When the hold is
   * older than `limits.max_overlap_wait_minutes`, the job may start with an override.
   * Otherwise returns the job, with an old overlap note cleared.
   */
  private async overlapCheck(job: Job, holders: readonly Holder[], reasons: boolean): Promise<OverlapAdmit | null> {
    if (job.state !== "implementing" || job.implement_runs !== 0) return { job, files: null, override: null };
    const { store } = this.deps;
    const files = plannedFiles(this.ctx, job);
    const hit = files ? findOverlap(files, holders.filter((h) => isHolder(h.job, job)), this.sharedFiles(job)) : null;
    if (hit) {
      const text = overlapNote(hit.holder.id, hit.files[0]!);
      const details = { text, holder: hit.holder.id, files: hit.files };
      const holding = reasons ? job.queued_reason === "file_overlap" : isOverlapNote(job.note);
      if (holding) {
        const start = overlapHoldStart(await store.listEvents(job.id));
        const maxMs = this.ctx.project(job).limits.max_overlap_wait_minutes * 60_000;
        if (start && this.now().getTime() - start.getTime() >= maxMs) return { job, files, override: { holder: hit.holder.id, files: hit.files } };
      }
      if (job.note !== text) job = await store.updateJob(job.id, { note: text });
      if (reasons) await this.setQueuedReason(job, "file_overlap", details);
      else if (!holding) await this.ctx.event(job, OVERLAP_HELD_EVENT, { reason: "file_overlap", ...details });
      return null;
    }
    if (isOverlapNote(job.note)) job = await store.updateJob(job.id, { note: null });
    return { job, files, override: null };
  }

  /**
   * After the scheduler picks a job that passed the overlap check: an override writes one
   * `overlap_override` event, and a first Implement run with a plan holds its files for the rest of the tick.
   */
  private async overlapAdmitted(admit: OverlapAdmit, holders: Holder[]): Promise<Job> {
    let job = admit.job;
    if (admit.override) {
      await this.ctx.event(job, "overlap_override", admit.override);
      if (isOverlapNote(job.note)) job = await this.deps.store.updateJob(job.id, { note: null });
    }
    if (admit.files && job.state === "implementing" && job.implement_runs === 0) holders.push({ job, files: admit.files });
    return job;
  }

  /** The `scheduling.shared_files` patterns of the job's worktree recipe; empty without a worktree or a valid recipe. */
  private sharedFiles(job: Job): string[] {
    if (!job.worktree || !existsSync(job.worktree)) return [];
    const loaded = loadRecipe(job.worktree);
    return loaded.ok ? loaded.recipe.scheduling.shared_files : [];
  }

  /**
   * Store a changed `queued_reason`. A new non-null reason also appends one `held` event;
   * clearing the reason appends none. The same reason again writes nothing.
   */
  private async setQueuedReason(job: Job, reason: QueuedReason | null, details: Record<string, unknown> = {}): Promise<void> {
    if ((job.queued_reason ?? null) === reason) return;
    await this.deps.store.updateJob(job.id, isOn("production_plan") ? { queued_reason: reason, queued_text: null } : { queued_reason: reason });
    if (reason === null) return;
    const text = reason === "dependency" || PLAN_REASONS.includes(reason) ? undefined : REASON_TEXT[reason as keyof typeof REASON_TEXT];
    await this.ctx.event(job, "held", { reason, ...(text ? { text } : {}), ...details });
  }

  /** The month's spend when the budget holds this new job back; null when the job may start. Writes nothing. */
  private async budgetReached(project: Project, job: Job): Promise<{ spent: number; budget: number } | null> {
    const budget = project.limits.monthly_budget_usd;
    if (!budget) return null;
    const isNew = job.state === "grilling" && job.round === 0 && job.station_attempt === 0;
    if (!isNew) return null;
    const month = new Date().toISOString().slice(0, 7);
    const spent = (await this.deps.store.listJobs({ projectId: project.id }))
      .filter((j) => j.updated_at.startsWith(month))
      .reduce((s, j) => s + j.cost_usd, 0);
    return spent < budget ? null : { spent, budget };
  }

  /** Budget-aware admission: past the monthly budget, no new work starts; started work finishes. */
  private async withinBudget(project: Project, job: Job): Promise<boolean> {
    const over = await this.budgetReached(project, job);
    if (!over) return true;
    const { spent, budget } = over;
    if (job.note !== "held: monthly budget reached") {
      await this.deps.store.updateJob(job.id, { note: "held: monthly budget reached" });
      await this.ctx.event(job, "held", { reason: "monthly budget reached", spent, budget });
    }
    return false;
  }

  private async runStation(job: Job): Promise<boolean> {
    const station = STATIONS[job.state]!;
    this.running.set(job.id, Date.now());
    if (isOn("factory_activity")) this.activity.set(job.id, { job_id: job.id, station: job.state, started_at: new Date().toISOString() });
    try {
      // Flag `ticket_priority` (D5): the aging clock restarts when a station run starts.
      if (isOn("ticket_priority")) job = await this.deps.store.updateJob(job.id, { runnable_since: this.now().toISOString() });
      const moved = await this.guard(job, () => station(this.ctx, job));
      const after = await this.ctx.reload(job);
      if (WAITING_STATES.includes(after.state) || TERMINAL_STATES.includes(after.state)) {
        await this.ctx.release(job.id);
      }
      return moved;
    } finally {
      this.running.delete(job.id);
      this.stalled.delete(job.id);
      this.activity.delete(job.id);
      this.checkDrained();
    }
  }

  /** Errors escalate the job instead of crashing the loop. */
  private async guard(job: Job, fn: () => Promise<boolean>): Promise<boolean> {
    try {
      return await fn();
    } catch (e) {
      if (e instanceof UsageLimitError) return this.usageLimit(job, e);
      const message = (e as Error).message;
      this.log(`[${job.id}] ${job.state} failed: ${message}`);
      await this.ctx.event(job, "error", { state: job.state, message });
      if (WAITING_STATES.includes(job.state)) return false;
      const transient = isTransientFailure(e);
      if (transient && (await this.retryLater(job, message))) return true;
      const retried = transient ? ` codeplant retried ${TRANSIENT_RETRY_MS.length} times.` : "";
      const reason =
        e instanceof AgentFailedError
          ? `The ${e.station} agent could not run, so nothing was attempted.${retried} Fix the agent's setup, then comment /retry.`
          : `codeplant hit an error while ${job.state}.${retried}`;
      try {
        return await this.ctx.escalate(await this.ctx.reload(job), reason, [e instanceof AgentFailedError ? e.agentMessage : message], job.state);
      } catch (e2) {
        this.log(`[${job.id}] could not escalate: ${(e2 as Error).message}`);
        return false;
      }
    }
  }

  /**
   * After a passing failure, run the same station again after a wait (2, 5, then 15 minutes).
   * Returns false when the retries are used up, so the caller escalates.
   */
  private async retryLater(job: Job, message: string): Promise<boolean> {
    try {
      const fresh = await this.ctx.reload(job);
      const n = fresh.transient_failures ?? 0;
      const wait = TRANSIENT_RETRY_MS[n];
      if (wait === undefined) return false;
      const at = new Date(Date.now() + wait).toISOString();
      await this.deps.store.updateJob(job.id, { transient_failures: n + 1, retry_at: at });
      await this.ctx.event(job, "retry_scheduled", { state: fresh.state, attempt: n + 1, of: TRANSIENT_RETRY_MS.length, retry_at: at, message });
      this.log(`[${job.id}] passing failure in ${fresh.state}; retry ${n + 1} of ${TRANSIENT_RETRY_MS.length} at ${at}`);
      return true;
    } catch (e2) {
      this.log(`[${job.id}] could not schedule a retry: ${(e2 as Error).message}`);
      return false;
    }
  }

  /** Hold the job until the usage limit resets; when the holds would pass 24 hours in total, escalate. */
  private async usageLimit(job: Job, e: UsageLimitError): Promise<boolean> {
    try {
      const fresh = await this.ctx.reload(job);
      const now = new Date();
      const length = Math.max(0, usageLimitHoldUntil(e.resetAt, now).getTime() - now.getTime());
      if ((fresh.usage_limit_held_ms ?? 0) + length <= USAGE_LIMIT_MAX_HELD_MS) return await this.ctx.holdForUsageLimit(fresh, e, now);
      await this.ctx.event(job, "error", { state: job.state, message: e.message });
      const reason = `The ${e.station} agent hit its usage limit again, and another hold would keep this job waiting for more than 24 hours in total. Check the agent's account, then comment /retry.`;
      return await this.ctx.escalate(fresh, reason, [e.agentMessage], job.state);
    } catch (e2) {
      this.log(`[${job.id}] could not hold for the usage limit: ${(e2 as Error).message}`);
      return false;
    }
  }

  /**
   * With `factory_activity` on, tick() awaits its station runs, so it runs the stall check every
   * second while they are in progress. The timer does not keep the process alive.
   */
  private stallTimer(): ReturnType<typeof setInterval> {
    let checking = false;
    const timer = setInterval(() => {
      if (checking || this.running.size === 0) return;
      checking = true;
      this.checkStalls()
        .catch((e: unknown) => this.log(`stall check failed: ${(e as Error).message}`))
        .finally(() => (checking = false));
    }, STALL_CHECK_INTERVAL_MS);
    timer.unref();
    return timer;
  }

  /** Stalled-job watchdog: flag station runs past the project's stall limit; reap orphan sandboxes. */
  private async watchdog(): Promise<void> {
    await this.checkStalls();
    const active = (await this.deps.store.listJobs({ activeOnly: true })).filter((j) => !WAITING_STATES.includes(j.state)).map((j) => j.id);
    const owner = (id: string) => id.split("--")[0]!;
    for (const orphan of await this.ctx.sandbox.orphans(active).catch(() => [] as string[])) {
      if (active.includes(owner(orphan)) || this.running.has(owner(orphan))) continue;
      await this.ctx.sandbox.release(orphan).catch(() => {});
    }
  }

  /**
   * Flag station runs past the project's stall limit, at most once per station run. With
   * `factory_activity` off, the limit measures wall time. With it on, it measures silence, and
   * codeplant also posts one comment on the ticket. It never stops the run.
   */
  async checkStalls(): Promise<void> {
    if (isOn("factory_activity")) return this.checkSilence();
    const now = Date.now();
    for (const [id, started] of this.running) {
      const job = await this.deps.store.getJob(id);
      if (!job || this.stalled.has(id)) continue;
      if (now - started > this.ctx.project(job).limits.stall_minutes * 60_000) {
        this.stalled.add(id);
        await this.ctx.event(job, "stalled", { state: job.state, minutes: Math.round((now - started) / 60_000) });
        this.log(`[${id}] stalled in ${job.state}`);
      }
    }
  }

  /** The flag-on stall rule: silence since the latest of the run start and the last activity. */
  private async checkSilence(): Promise<void> {
    const now = Date.now();
    for (const [id, started] of [...this.running]) {
      if (this.stalled.has(id)) continue;
      const job = await this.deps.store.getJob(id);
      if (!job) continue;
      const tracked = this.ctx.activity.get(id)?.current();
      const last = Math.max(started, tracked ? Date.parse(tracked.at) : Number.NEGATIVE_INFINITY);
      const silent = now - last;
      if (silent <= this.ctx.project(job).limits.stall_minutes * 60_000) continue;
      // Mark the run first, so a second check never posts a second comment for this station run.
      this.stalled.add(id);
      const minutes = Math.floor(silent / 60_000);
      const lastAction = tracked?.action ?? job.activity?.action ?? "none";
      const body = `The ${job.state} station has had no activity for ${minutes} minutes. Last action: ${lastAction}. codeplant does not stop the run.`;
      try {
        await this.ctx.forge(job).postComment(jobTicket(job), renderNotice(body));
      } catch (e) {
        this.log(`[${id}] could not post the stall comment: ${(e as Error).message}`);
      }
      await this.ctx.event(job, "stalled", { state: job.state, minutes, last_action: lastAction });
      this.log(`[${id}] stalled in ${job.state}: no activity for ${minutes} minutes`);
    }
  }

  // ── intake ─────────────────────────────────────────────────────────────────

  private async intake(project: Project): Promise<number> {
    const forge = this.deps.forge(project);
    let created = 0;
    const triggered = await forge.findTriggeredTickets(project.trigger_label);
    for (const t of triggered) {
      if (await this.intakeTicket(project, t.number, t.triggeredBy, t.triggeredAt)) created++;
    }
    if (isOn("ticket_priority")) await this.refreshPriorities(project, triggered);
    return created;
  }

  /**
   * Flag `ticket_priority`: update the priority of the active jobs of each triggered ticket from
   * the labels in the list response, with no extra forge request. Sub-issues of split parts are
   * skipped (children use the parent ticket's priority). Jobs whose ticket is not listed keep theirs.
   */
  private async refreshPriorities(project: Project, triggered: TriggeredTicket[]): Promise<void> {
    const { store } = this.deps;
    const all = await store.listJobs({ projectId: project.id });
    const active = all.filter((j) => !TERMINAL_STATES.includes(j.state));
    for (const t of triggered) {
      if (!t.labels || all.some((j) => j.sub_issue === t.number)) continue;
      const priority = labelPriority(t.labels);
      for (const job of active) {
        if (job.ticket_number === t.number && job.priority !== priority) await store.updateJob(job.id, { priority });
      }
    }
  }

  /**
   * Start a job for a ticket (label or `/codeplant` comment). Returns the job if one was created.
   * A ticket whose latest job ended as `abandoned` or `declined` restarts with a new job. Polling
   * passes `triggeredAt`; a polled restart needs a trigger label applied after the old job ended.
   */
  async intakeTicket(project: Project, ticketNumber: number, triggeredBy: string | null, triggeredAt?: string | null): Promise<Job | null> {
    const { store } = this.deps;
    const forge = this.deps.forge(project);
    const all = await store.listJobs({ projectId: project.id });
    if (isOn("sub_issues") && all.some((j) => j.sub_issue === ticketNumber)) return null;
    const jobs = all.filter((j) => j.ticket_number === ticketNumber);
    const topLevel = jobs.filter((j) => !j.parent_job_id).sort((a, b) => a.created_at.localeCompare(b.created_at) || runNumber(a) - runNumber(b));
    const latest = topLevel[topLevel.length - 1];
    if (latest) {
      const endedAt = restartableSince(latest, jobs);
      if (!endedAt) return null;
      if (triggeredAt !== undefined && (!triggeredAt || triggeredAt <= endedAt)) return null;
    }
    const key = `${project.id}#${ticketNumber}`;
    // An operator who added the backlog issue to the chart is the trigger, whoever applied the label.
    const placement = isOn("production_plan") ? backlogPlacement(await store.getPlan(project.id), ticketNumber) : null;
    if (placement) {
      triggeredBy = placement.by;
    } else if (!triggeredBy || !project.trigger_allowlist.includes(triggeredBy)) {
      if (!this.ignoredTriggers.has(key)) {
        this.ignoredTriggers.add(key);
        this.log(`[${project.id}] ignoring #${ticketNumber}: triggered by ${triggeredBy ?? "unknown"}, who is not on the trigger allowlist`);
      }
      return null;
    }
    const ticket = await forge.getTicket(ticketNumber);
    const excluded = ticket.labels.filter((l) => project.triage.exclude_labels.includes(l));
    if (excluded.length) {
      if (!this.ignoredTriggers.has(key)) {
        this.ignoredTriggers.add(key);
        await forge.postComment(ticketNumber, renderNotice(`codeplant: not starting, because this ticket is labelled ${excluded.map((l) => `\`${l}\``).join(", ")}.`));
      }
      return null;
    }
    if (!latest) {
      const job = await store.createJob(project.id, ticketNumber, priorityFromLabels(ticket.labels));
      await this.ctx.event(job, "intake", { ticket: forge.ticketRef(ticketNumber), triggeredBy });
      await this.addToPlan(job);
      this.log(`[${job.id}] intake from ${forge.ticketRef(ticketNumber)}`);
      await syncTicketStatus(this.ctx, job, job.state);
      return job;
    }

    // Restart: a fresh job that ignores every comment posted before now (old commands and rounds).
    const n = topLevel.length + 1;
    const floor = (await forge.listComments(ticketNumber, 0)).reduce((m, c) => Math.max(m, c.id), 0);
    const job = await store.createJob(project.id, ticketNumber, {
      id: `${project.id}-${ticketNumber}-${n}`,
      branch: `codeplant/${ticketNumber}-${n}`,
      last_comment_id: floor,
      comment_floor: floor,
      ...priorityFromLabels(ticket.labels),
    });
    await this.ctx.event(job, "intake", { ticket: forge.ticketRef(ticketNumber), triggeredBy, restart_of: latest.id });
    await this.addToPlan(job);
    this.log(`[${job.id}] restart of ${latest.id} from ${forge.ticketRef(ticketNumber)}`);
    await forge.postComment(
      ticketNumber,
      renderNotice(`codeplant: restarting this ticket as job \`${job.id}\`. The earlier job \`${latest.id}\` stays as it is. Grill starts again and reads only comments posted from now on.`),
    );
    await syncTicketStatus(this.ctx, job, job.state);
    return job;
  }
}

/** Run number of a top-level job: `<project>-<ticket>` is 1, `<project>-<ticket>-<n>` is n. */
function runNumber(job: Job): number {
  const suffix = job.id.slice(`${job.project_id}-${job.ticket_number}`.length);
  return suffix.startsWith("-") ? Number(suffix.slice(1)) || 1 : 1;
}

/**
 * The time the ticket's work ended, if a restart is allowed: the latest top-level job is
 * `abandoned` or `declined`, or it is a split (`done`) whose child jobs all ended that way.
 */
function restartableSince(latest: Job, jobs: Job[]): string | null {
  const ended = (j: Job) => j.state === "abandoned" || j.state === "declined";
  if (ended(latest)) return latest.updated_at;
  if (latest.state !== "done") return null;
  const children = jobs.filter((j) => j.parent_job_id === latest.id);
  if (!children.length || !children.every(ended)) return null;
  return children.map((c) => c.updated_at).reduce((a, b) => (a > b ? a : b));
}

/** A part with a sub-issue plans before its dependencies merge (`sub_issues` on); only Plan skips the hold. */
function plansEarly(job: Job): boolean {
  return isOn("sub_issues") && job.sub_issue != null && job.state === "planning";
}
