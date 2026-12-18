import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, sep } from "node:path";
import { agentFor, type Config, type Project, type StationAgentKey } from "../config.js";
import { type Plan, PlanSchema, type Spec, SpecSchema } from "../contract/schemas.js";
import { parseFrontmatter, validateFile } from "../contract/validate.js";
import type { AgentDriver, AgentRunRequest, AgentRunResult, StationName } from "../drivers/types.js";
import type { Forge } from "../forge/types.js";
import { isOn } from "../flags.js";
import { renderEscalation } from "../render.js";
import { HostSandbox } from "../sandbox/host.js";
import type { CommandRunner, Sandbox } from "../sandbox/types.js";
import type { SecretProvider } from "../secrets.js";
import type { Job, JobPatch, JobState, JobStore } from "../store/types.js";
import type { ShellRun } from "../verify.js";
import { archiveRun, discardUncommitted, ensureWorktree, uncommittedFiles } from "../workspace.js";
import { ActivityTracker } from "./activity.js";
import { inSetPhase, noticeBlockedPart, partAbandoned } from "./split-gate.js";
import { jobTicket, syncTicketStatus } from "./ticket-status.js";

/** The agent could not work at all; retrying the station would only fail the same way. */
export class AgentFailedError extends Error {
  constructor(
    readonly station: StationName,
    readonly agentMessage: string,
  ) {
    super(`The ${station} agent could not run: ${agentMessage}`);
  }
}

/** The agent stopped at its account's usage limit; the job waits for the reset instead of escalating. */
export class UsageLimitError extends Error {
  constructor(
    readonly station: StationName,
    readonly driverName: string,
    readonly agentMessage: string,
    readonly resetAt?: string,
  ) {
    super(`The ${station} agent hit its usage limit: ${agentMessage}`);
  }
}

/** Waits before the automatic retries after a passing failure; once they are used up, the job escalates. */
export const TRANSIENT_RETRY_MS = [2 * 60_000, 5 * 60_000, 15 * 60_000];

/**
 * A failure that usually goes away on its own: the agent could not start for a reason other than
 * a wrong credential (for example a login that lapsed for a moment while another run refreshed
 * it), or the network or the forge failed. These are retried after a wait instead of escalating
 * at once. A rejected key or failed authentication needs a human, so it still escalates at once.
 */
export function isTransientFailure(e: unknown): boolean {
  if (e instanceof AgentFailedError) return !/invalid api key|failed to authenticate|authentication_error|permission denied|forbidden/i.test(e.agentMessage);
  const message = e instanceof Error ? e.message : String(e);
  return /\b(ENOTFOUND|EAI_AGAIN|EHOSTUNREACH|ENETUNREACH|ECONNRESET|ECONNREFUSED|ETIMEDOUT|UND_ERR_\w+)\b|socket hang up|fetch failed|No server is currently available|\b(502|503|504) /i.test(message);
}

/** Time added after the reset time, for small clock differences. */
export const USAGE_LIMIT_MARGIN_MS = 2 * 60_000;
/** How long a job waits when the agent message has no readable reset time. */
export const USAGE_LIMIT_FALLBACK_MS = 15 * 60_000;
/** Past this total hold time, a new usage limit escalates the job. */
export const USAGE_LIMIT_MAX_HELD_MS = 24 * 60 * 60_000;

/**
 * When a usage-limit hold ends: the reset time plus the margin, or now plus the fallback.
 * It fails closed: a reset time that is not a valid date, or that ends the hold more than
 * 24 hours from now, uses the fallback, so one wrong match cannot pause a driver for years.
 */
export function usageLimitHoldUntil(resetAt: string | undefined, now: Date): Date {
  const reset = resetAt ? Date.parse(resetAt) : Number.NaN;
  const until = reset + USAGE_LIMIT_MARGIN_MS;
  if (Number.isFinite(until) && until - now.getTime() <= USAGE_LIMIT_MAX_HELD_MS) return new Date(until);
  return new Date(now.getTime() + USAGE_LIMIT_FALLBACK_MS);
}

/** The job note for a usage-limit hold, with the resume time in the server's local time. */
export function usageLimitNote(until: string): string {
  const d = new Date(until);
  const hhmm = `${String(d.getHours()).padStart(2, "0")}:${String(d.getMinutes()).padStart(2, "0")}`;
  return `held: usage limit, resumes at ${hhmm}`;
}

export interface EngineDeps {
  config: Config;
  store: JobStore;
  forge: (project: Project) => Forge;
  /** The agent for a station, from the project's agent config. */
  driver: (project: Project, station: StationAgentKey) => AgentDriver;
  sandbox?: Sandbox;
  secrets?: SecretProvider;
  log?: (message: string) => void;
  /** Called after every event is stored (serve streams it to the dashboard). */
  onEvent?: (jobId: string) => void;
  /** The scheduler clock for the production plan; defaults to the system clock. */
  now?: () => Date;
}

export interface Workspace {
  path: string;
  branch: string;
  baseSha: string;
}

export function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

export const READ_ONLY_ROLE = [
  "You are read-only: do not modify, create or delete any repository file.",
  "The only files you may write are the required outputs under .codeplant/out/.",
];

/** Shared helpers every station uses: state transitions, escalation, agent runs, artifacts. */
export class Ctx {
  readonly log: (message: string) => void;
  readonly sandbox: Sandbox;
  private readonly sandboxIds = new Set<string>();
  /** The live activity of each running station run, by job id (flag `factory_activity`). */
  readonly activity = new Map<string, ActivityTracker>();

  constructor(readonly deps: EngineDeps) {
    this.log = deps.log ?? (() => {});
    this.sandbox = deps.sandbox ?? new HostSandbox();
  }

  get config(): Config {
    return this.deps.config;
  }

  get store(): JobStore {
    return this.deps.store;
  }

  project(job: Job | string): Project {
    const id = typeof job === "string" ? job : job.project_id;
    const p = this.config.projects.find((x) => x.id === id);
    if (!p) throw new Error(`unknown project ${id}`);
    return p;
  }

  forge(job: Job): Forge {
    return this.deps.forge(this.project(job));
  }

  async event(job: Job, type: string, data: Record<string, unknown> = {}): Promise<void> {
    await this.store.appendEvent(job.id, type, data);
    this.deps.onEvent?.(job.id);
  }

  async transition(job: Job, to: JobState, patch: JobPatch = {}): Promise<Job> {
    // A new state starts with a fresh count of passing failures.
    const reset = job.state !== to && (job.transient_failures || job.retry_at) ? { transient_failures: 0, retry_at: null } : {};
    // Flag `ticket_priority` (D5): the aging clock restarts when the job changes state.
    const clock = isOn("ticket_priority") && job.state !== to ? { runnable_since: (this.deps.now?.() ?? new Date()).toISOString() } : {};
    const updated = await this.store.updateJob(job.id, { ...reset, ...patch, ...clock, state: to });
    if (job.state !== to) {
      await this.event(job, "state", { from: job.state, to });
      this.log(`[${job.id}] ${job.state} → ${to}`);
      await syncTicketStatus(this, updated, to);
      if (to === "abandoned") await partAbandoned(this, updated).catch((err: unknown) => this.event(job, "notice_failed", { error: String(err) }));
    }
    return updated;
  }

  async reload(job: Job): Promise<Job> {
    return (await this.store.getJob(job.id))!;
  }

  notes(job: Job): string[] {
    return job.note ? job.note.split("\n").filter(Boolean) : [];
  }

  jobDir(job: Job): string {
    const dir = join(this.config.data_dir, "jobs", job.id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  /** The directory holding the job's shared artifacts (spec, plan…): the parent's for split jobs. */
  specDir(job: Job): string {
    const dir = join(this.config.data_dir, "jobs", job.parent_job_id ?? job.id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  scratch(job: Job, name: string): string {
    return join(this.config.data_dir, "scratch", job.id, name);
  }

  nextRunDir(job: Job, station: StationName): string {
    const runs = join(this.jobDir(job), "runs");
    mkdirSync(runs, { recursive: true });
    return join(runs, `${String(readdirSync(runs).length + 1).padStart(3, "0")}-${station}`);
  }

  async workspace(job: Job): Promise<Workspace> {
    if (job.worktree && job.branch && job.base_sha && existsSync(job.worktree)) {
      return { path: job.worktree, branch: job.branch, baseSha: job.base_sha };
    }
    const branch = job.branch ?? (job.parent_job_id ? `codeplant/${job.id}` : `codeplant/${job.ticket_number}`);
    const ws = await ensureWorktree(this.project(job), this.config.data_dir, job.id, branch);
    await this.store.updateJob(job.id, { worktree: ws.path, branch: ws.branch, base_sha: ws.baseSha });
    return ws;
  }

  /**
   * The sandbox runner for a directory. Containers mount one root, so the job worktree, the
   * job's scratch area (clean Verify/Review worktrees) and anything else get separate sandboxes.
   */
  async runner(job: Job, dir: string, image?: string): Promise<CommandRunner> {
    const scratchRoot = join(this.config.data_dir, "scratch", job.id);
    const inside = (root: string) => dir === root || dir.startsWith(root + sep);
    const [id, workspace] =
      job.worktree && inside(job.worktree)
        ? [job.id, job.worktree]
        : inside(scratchRoot)
          ? [`${job.id}--scratch`, scratchRoot]
          : [`${job.id}--${sha256(dir).slice(0, 8)}`, dir];
    this.sandboxIds.add(id);
    return this.sandbox.runnerFor({ id, workspace, image: image ?? this.config.docker_image, egressAllowlist: this.project(job).egress_allowlist });
  }

  /** Release every sandbox this job used. */
  async release(jobId: string): Promise<void> {
    for (const id of [...this.sandboxIds]) {
      if (id === jobId || id.startsWith(`${jobId}--`)) {
        await this.sandbox.release(id).catch(() => {});
        this.sandboxIds.delete(id);
      }
    }
  }

  /** Recipe commands for this job, each through the sandbox that owns its directory. */
  async shellRun(job: Job): Promise<ShellRun> {
    return async (command, cwd, timeoutMs, network) =>
      (await this.runner(job, cwd)).run(command, [], { cwd, timeoutMs, shell: true, network: network ?? "none", env: { CI: "1" } });
  }

  async agentEnv(project: Project): Promise<Record<string, string>> {
    const env: Record<string, string> = {};
    if (!this.deps.secrets) return env;
    for (const name of project.agent_env_secrets) {
      const v = await this.deps.secrets.get(project.id, name);
      if (v !== undefined) env[name] = v;
    }
    return env;
  }

  /**
   * Run one agent station in `dir` (the job workspace or a scratch worktree). Read-only
   * stations that touch repository files are rolled back and reported as a violation.
   */
  async runAgent(
    job: Job,
    station: StationName,
    dir: string,
    brief: string,
    opts: { readOnly: boolean; agentKey?: StationAgentKey; model?: string },
  ): Promise<{ violation?: string[] }> {
    const project = this.project(job);
    writeFileSync(join(dir, ".codeplant", "in", "brief.md"), brief);
    const runDir = this.nextRunDir(job, station);
    const key = opts.agentKey ?? (station as StationAgentKey);
    const driver = this.deps.driver(project, key);
    const request: AgentRunRequest = {
      station,
      workspace: dir,
      readOnly: opts.readOnly,
      timeoutMs: project.limits.station_timeout_seconds * 1000,
      budgetUsd: project.limits.station_budget_usd,
      logPath: join(runDir, "agent.log"),
      runner: await this.runner(job, dir),
      model: opts.model ?? agentFor(project, key).model,
      env: await this.agentEnv(project),
    };
    const result = isOn("factory_activity") ? await this.runTracked(job, station, driver, request) : await driver.run(request);
    await this.event(job, "agent_run", { station, driver: driver.name, ...result });
    if (result.costUsd) {
      const fresh = await this.reload(job);
      await this.store.updateJob(job.id, { cost_usd: fresh.cost_usd + result.costUsd });
    }
    const produced = existsSync(join(dir, ".codeplant", "out")) && readdirSync(join(dir, ".codeplant", "out")).length > 0;
    archiveRun(dir, runDir);
    if (result.usageLimit && !produced) {
      await discardUncommitted(dir);
      throw new UsageLimitError(station, driver.name, result.usageLimit.message, result.usageLimit.resetAt);
    }
    if (result.error && !produced) {
      await discardUncommitted(dir);
      throw new AgentFailedError(station, result.error);
    }
    if (opts.readOnly) {
      const touched = await uncommittedFiles(dir);
      if (touched.length) {
        await discardUncommitted(dir);
        return { violation: [`read-only station modified repository files (discarded): ${touched.join(", ")}`] };
      }
    }
    return {};
  }

  /** Run the driver with an ActivityTracker, then append one `activity` event for the run. */
  private async runTracked(job: Job, station: StationName, driver: AgentDriver, request: AgentRunRequest): Promise<AgentRunResult> {
    const tracker = new ActivityTracker({
      station,
      write: async (activity) => void (await this.store.updateJob(job.id, { activity })),
    });
    this.activity.set(job.id, tracker);
    try {
      await tracker.start();
      return await driver.run({ ...request, onActivity: (update) => tracker.record(update) });
    } finally {
      if (this.activity.get(job.id) === tracker) this.activity.delete(job.id);
      const final = await tracker.finish();
      await this.event(job, "activity", { station, message_count: final.message_count, last_action: final.action });
    }
  }

  /**
   * Run Verify with an ActivityTracker for station verify (flag `factory_activity`). `fn` gets the
   * tracker's check() as its onCheck callback, so each check start is written at once.
   */
  async trackVerify<T>(job: Job, fn: (onCheck: (id: string) => Promise<void>) => Promise<T>): Promise<T> {
    if (!isOn("factory_activity")) return fn(async () => {});
    const tracker = new ActivityTracker({
      station: "verify",
      write: async (activity) => void (await this.store.updateJob(job.id, { activity })),
    });
    this.activity.set(job.id, tracker);
    try {
      return await fn((id) => tracker.check(id));
    } finally {
      if (this.activity.get(job.id) === tracker) this.activity.delete(job.id);
      await tracker.finish().catch(() => {});
    }
  }

  async escalate(job: Job, reason: string, details: string[], resume: JobState): Promise<boolean> {
    const gate = await this.forge(job).postComment(jobTicket(job), renderEscalation(reason, details));
    if (await inSetPhase(this, job)) {
      // The parent notice is extra: a failure must not hide the escalation on the sub-issue.
      await noticeBlockedPart(this, job, reason).catch((err: unknown) => this.event(job, "notice_failed", { error: String(err) }));
    }
    await this.event(job, "escalated", { reason, details, resume });
    await this.transition(job, "escalated", { resume_state: resume, escalation_reason: reason, gate_comment_id: gate });
    return true;
  }

  /**
   * Hold the job until its agent's usage limit resets. The hold is no station attempt and posts
   * no comment. The scheduler reads usage_limit_until to pause every run with the same driver.
   */
  async holdForUsageLimit(job: Job, e: UsageLimitError, now: Date = new Date()): Promise<boolean> {
    const until = usageLimitHoldUntil(e.resetAt, now);
    const fresh = await this.reload(job);
    const note = usageLimitNote(until.toISOString());
    await this.store.updateJob(job.id, {
      usage_limit_until: until.toISOString(),
      usage_limit_held_ms: (fresh.usage_limit_held_ms ?? 0) + Math.max(0, until.getTime() - now.getTime()),
      note,
      ...(isOn("factory_activity") ? { queued_reason: "usage_limit" as const } : {}),
    });
    await this.event(job, "held", { reason: "usage limit", driver: e.driverName, resumes_at: until.toISOString(), message: e.agentMessage });
    this.log(`[${job.id}] ${note} (${e.driverName})`);
    return true;
  }

  /** Invalid output: retry the station with the errors as guidance, then escalate. */
  async rejectOutput(job: Job, station: StationName, errors: string[]): Promise<boolean> {
    await this.event(job, "output_rejected", { station, errors });
    const attempt = job.station_attempt + 1;
    if (attempt > this.project(job).limits.station_retries) {
      return this.escalate(job, `The ${station} station did not produce valid output after ${attempt} attempt(s).`, errors, job.state);
    }
    await this.store.updateJob(job.id, { station_attempt: attempt, note: ["Your previous output was rejected by codeplant:", ...errors].join("\n") });
    return true;
  }

  /** The approved spec, checked against the hash the approver signed off. */
  approvedSpec(job: Job): Spec {
    const raw = readFileSync(join(this.specDir(job), "spec.md"), "utf8");
    if (!job.approved_spec_hash || sha256(raw) !== job.approved_spec_hash) {
      throw new Error("the stored spec does not match the approved spec hash");
    }
    const v = SpecSchema.safeParse(parseFrontmatter(raw).data);
    if (!v.success) throw new Error("the approved spec no longer validates");
    return v.data;
  }

  /** Acceptance criteria this job is responsible for. */
  acIds(job: Job, spec: Spec): string[] {
    const ids = job.ac_ids ?? spec.acceptance_criteria.map((a) => a.id);
    if (!job.flag_removal || !job.feature_flag) return ids;
    const retired = new Set(retiredByFlagRemoval(spec, job.feature_flag));
    return ids.filter((id) => !retired.has(id));
  }

  storedPlan(job: Job): Plan {
    const v = validateFile(join(this.jobDir(job), "plan.md"), PlanSchema, "markdown");
    if (!v.ok) throw new Error(`stored plan is invalid: ${v.errors.join("; ")}`);
    return v.value;
  }

  readJson<T>(path: string): T | undefined {
    return existsSync(path) ? (JSON.parse(readFileSync(path, "utf8")) as T) : undefined;
  }
}

/**
 * Criteria that describe the feature flag being off. Removing the flag deletes that path, so a
 * flag-removal job cannot keep them passing and does not trace, hold out or plan for them.
 */
export function retiredByFlagRemoval(spec: Spec, flag: string): string[] {
  const name = flag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const off = new RegExp(`(?:^|[^\\w])(?:flag\\s+)?\`?${name}\`?(?:\\s+flag)?\\s+is\\s+off\\b|^the\\s+(?:feature\\s+)?flag\\s+is\\s+off\\b`, "i");
  return spec.acceptance_criteria.filter((a) => off.test(a.given)).map((a) => a.id);
}
