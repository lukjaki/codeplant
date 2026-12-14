import { createHash } from "node:crypto";
import { copyFileSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSkill, renderBrief, type UntrustedBlock } from "./brief.js";
import { checkGuardrails, checkPlan } from "./checks.js";
import { type Command, isCodeplantComment, parseCommands } from "./commands.js";
import type { Config, Project } from "./config.js";
import {
  ImplementReportSchema,
  PlanSchema,
  RoundSchema,
  SpecSchema,
  type Plan,
  type Spec,
  type VerifyReport,
} from "./contract/schemas.js";
import { parseFrontmatter, validateFile } from "./contract/validate.js";
import type { AgentDriver, StationName } from "./drivers/types.js";
import type { Forge } from "./forge/types.js";
import { loadRecipe, type Recipe } from "./recipe.js";
import {
  renderChangeRequestBody,
  renderEscalation,
  renderNotice,
  renderPlan,
  renderRound,
  renderSpecForApproval,
} from "./render.js";
import type { Job, JobState, Store } from "./store.js";
import { git } from "./util/exec.js";
import { runVerify } from "./verify.js";
import {
  archiveRun,
  changedFiles,
  commitAll,
  discardUncommitted,
  ensureWorktree,
  resetIO,
  uncommittedFiles,
} from "./workspace.js";

export interface EngineDeps {
  config: Config;
  store: Store;
  forge: (project: Project) => Forge;
  driver: (project: Project) => AgentDriver;
  log?: (message: string) => void;
}

interface Workspace {
  path: string;
  branch: string;
  baseSha: string;
}

type Transition = { state: JobState; patch?: Partial<Job> };

const WAITING_STATES: readonly JobState[] = ["awaiting_reply", "awaiting_approval", "awaiting_plan_approval", "escalated"];

const READ_ONLY_ROLE = [
  "You are read-only: do not modify, create or delete any repository file.",
  "The only files you may write are the required outputs under .codeplant/out/.",
];

function sha256(text: string): string {
  return createHash("sha256").update(text).digest("hex");
}

/**
 * The job state machine (ADR-0008). Each tick does intake for every project and advances
 * every active job by at most one station run. Waiting states only read comments.
 */
export class Engine {
  private readonly log: (message: string) => void;
  private readonly ignoredTriggers = new Set<string>();

  constructor(private readonly deps: EngineDeps) {
    this.log = deps.log ?? (() => {});
  }

  /** Returns how many jobs made progress. */
  async tick(): Promise<number> {
    let progress = 0;
    for (const project of this.deps.config.projects) {
      const forge = this.deps.forge(project);
      try {
        progress += await this.intake(project, forge);
      } catch (e) {
        this.log(`[${project.id}] intake failed: ${(e as Error).message}`);
      }
      for (const job of this.deps.store.listJobs({ projectId: project.id, activeOnly: true })) {
        try {
          if (await this.step(project, forge, job)) progress++;
        } catch (e) {
          const message = (e as Error).message;
          this.log(`[${job.id}] ${job.state} failed: ${message}`);
          this.deps.store.appendEvent(job.id, "error", { state: job.state, message });
          if (!WAITING_STATES.includes(job.state)) {
            try {
              await this.escalate(forge, job, `codeplant hit an error while ${job.state}.`, [message], job.state);
              progress++;
            } catch (e2) {
              this.log(`[${job.id}] could not escalate: ${(e2 as Error).message}`);
            }
          }
        }
      }
    }
    return progress;
  }

  /** Tick until nothing moves (used by `run --once` and tests). */
  async runUntilIdle(maxTicks = 100): Promise<number> {
    for (let i = 1; i <= maxTicks; i++) {
      if ((await this.tick()) === 0) return i;
    }
    return maxTicks;
  }

  // ── intake ────────────────────────────────────────────────────────────────

  private async intake(project: Project, forge: Forge): Promise<number> {
    let created = 0;
    for (const t of await forge.findTriggeredTickets(project.trigger_label)) {
      if (this.deps.store.findJobByTicket(project.id, t.number)) continue;
      if (!t.triggeredBy || !project.trigger_allowlist.includes(t.triggeredBy)) {
        const key = `${project.id}#${t.number}`;
        if (!this.ignoredTriggers.has(key)) {
          this.ignoredTriggers.add(key);
          this.log(`[${project.id}] ignoring #${t.number}: labelled by ${t.triggeredBy ?? "unknown"}, who is not on the trigger allowlist`);
        }
        continue;
      }
      const job = this.deps.store.createJob(project.id, t.number);
      this.deps.store.appendEvent(job.id, "intake", { ticket: forge.ticketRef(t.number), triggeredBy: t.triggeredBy });
      this.log(`[${job.id}] intake from ${forge.ticketRef(t.number)}`);
      created++;
    }
    return created;
  }

  private async step(project: Project, forge: Forge, job: Job): Promise<boolean> {
    switch (job.state) {
      case "grilling":
        return this.grill(project, forge, job);
      case "planning":
        return this.plan(project, forge, job);
      case "implementing":
        return this.implement(project, forge, job);
      case "verifying":
        return this.verify(project, forge, job);
      case "shipping":
        return this.ship(project, forge, job);
      case "awaiting_reply":
      case "awaiting_approval":
      case "awaiting_plan_approval":
      case "escalated":
        return this.handleComments(project, forge, job);
      default:
        return false;
    }
  }

  // ── human input ───────────────────────────────────────────────────────────

  private async handleComments(project: Project, forge: Forge, job: Job): Promise<boolean> {
    const comments = await forge.listComments(job.ticket_number, job.last_comment_id);
    if (!comments.length) return false;
    let lastId = job.last_comment_id;
    let next: Transition | null = null;
    let gotReply = false;

    for (const c of comments) {
      lastId = c.id;
      if (isCodeplantComment(c.body)) continue;
      const isApprover = project.approvers.includes(c.author);
      if (!isApprover && !project.trigger_allowlist.includes(c.author)) {
        this.deps.store.appendEvent(job.id, "comment_ignored", { comment: c.id, author: c.author, reason: "not allowlisted" });
        continue;
      }
      const commands = parseCommands(c.body);
      for (const cmd of commands) {
        const reject = (reason: string) =>
          this.deps.store.appendEvent(job.id, "command_ignored", { comment: c.id, author: c.author, command: cmd.name, reason });
        if (!isApprover) {
          reject("not an approver");
          continue;
        }
        if (c.id <= (job.gate_comment_id ?? 0)) {
          reject("posted before the item it would approve");
          continue;
        }
        const t = this.commandTransition(job, cmd);
        if (!t) {
          reject(`not valid while ${job.state}`);
          continue;
        }
        this.deps.store.appendEvent(job.id, "command", { comment: c.id, author: c.author, command: cmd.name, arg: cmd.arg });
        next = t;
        break;
      }
      if (next) break;
      if (!commands.length && job.state === "awaiting_reply") gotReply = true;
    }

    if (next) {
      if (next.state === "abandoned") await forge.postComment(job.ticket_number, renderNotice("codeplant: job abandoned."));
      this.transition(job, next.state, { ...next.patch, last_comment_id: lastId });
      return true;
    }
    if (gotReply) {
      this.transition(job, "grilling", { last_comment_id: lastId, station_attempt: 0, note: null });
      return true;
    }
    this.deps.store.updateJob(job.id, { last_comment_id: lastId });
    return false;
  }

  private commandTransition(job: Job, cmd: Command): Transition | null {
    const fresh = { station_attempt: 0, note: null } satisfies Partial<Job>;
    if (cmd.name === "abandon") return { state: "abandoned" };
    switch (job.state) {
      case "awaiting_approval":
        if (cmd.name === "approve-spec") return { state: "planning", patch: { ...fresh, approved_spec_hash: job.spec_hash } };
        if (cmd.name === "revise") {
          return { state: "grilling", patch: { ...fresh, note: `An approver asked for revisions before approving: ${cmd.arg || "(no details)"}` } };
        }
        return null;
      case "awaiting_plan_approval":
        if (cmd.name === "approve-plan") return { state: "implementing", patch: fresh };
        if (cmd.name === "replan") return { state: "planning", patch: { ...fresh, note: `Approver guidance for a new plan: ${cmd.arg || "(none)"}` } };
        return null;
      case "escalated": {
        const reset = { ...fresh, repair_attempts: 0, last_failure_signature: null, escalation_reason: null };
        if (cmd.name === "retry") {
          return { state: job.resume_state ?? "implementing", patch: { ...reset, note: cmd.arg ? `Approver hint: ${cmd.arg}` : null } };
        }
        if (cmd.name === "replan" && job.approved_spec_hash) {
          return { state: "planning", patch: { ...reset, note: cmd.arg ? `Approver guidance for a new plan: ${cmd.arg}` : null } };
        }
        return null;
      }
      default:
        return null;
    }
  }

  // ── stations ──────────────────────────────────────────────────────────────

  private async grill(project: Project, forge: Forge, job: Job): Promise<boolean> {
    const ws = await this.workspace(project, job);
    const ticket = await forge.getTicket(job.ticket_number);
    const comments = await forge.listComments(job.ticket_number, 0);
    const maxSeen = comments.reduce((m, c) => Math.max(m, c.id), job.last_comment_id);

    const untrusted: UntrustedBlock[] = [
      { source: `ticket #${ticket.number}`, author: ticket.author, content: `# ${ticket.title}\n\n${ticket.body}` },
    ];
    for (const c of comments) {
      if (isCodeplantComment(c.body)) untrusted.push({ source: "earlier codeplant comment", author: "codeplant", content: c.body });
      else if (project.approvers.includes(c.author) || project.trigger_allowlist.includes(c.author)) {
        untrusted.push({ source: `reply (comment ${c.id})`, author: c.author, content: c.body });
      }
    }

    const { outDir } = resetIO(ws.path);
    const nextRound = job.round + 1;
    const ref = forge.ticketRef(job.ticket_number);
    const brief = renderBrief({
      station: "grill",
      jobId: job.id,
      attempt: job.station_attempt + 1,
      role: [...READ_ONLY_ROLE, `This ticket is ${ref}. Rounds already posted: ${job.round}.`],
      skill: loadSkill("grill"),
      inputs: [],
      outputs: [
        {
          file: ".codeplant/out/round.md",
          description: `if questions remain: YAML frontmatter only, with \`contract: codeplant/0.1\`, \`round: ${nextRound}\`, \`self_answered\` and \`questions\` (see docs/artifact-contract.md §5.1).`,
        },
        {
          file: ".codeplant/out/spec.md",
          description: `if nothing is left to decide: the spec, as YAML frontmatter with \`contract: codeplant/0.1\`, \`ticket: "${ref}"\`, \`work_type\`, \`intent\`, \`in_scope\`, \`out_of_scope\`, \`decisions\`, \`acceptance_criteria\` (and \`repro\` for bugs).`,
        },
      ],
      doneWhen: ["Exactly one of .codeplant/out/round.md and .codeplant/out/spec.md exists and matches the contract."],
      notes: this.notes(job),
      untrusted,
    });
    const run = await this.runAgent(project, job, "grill", ws, brief);
    if (run.violation) return this.rejectOutput(forge, job, "grill", run.violation);

    const roundPath = join(outDir, "round.md");
    const specPath = join(outDir, "spec.md");
    if (existsSync(roundPath) === existsSync(specPath)) {
      return this.rejectOutput(forge, job, "grill", ["write exactly one of .codeplant/out/round.md or .codeplant/out/spec.md"]);
    }

    if (existsSync(roundPath)) {
      const v = validateFile(roundPath, RoundSchema, "markdown");
      if (!v.ok) return this.rejectOutput(forge, job, "grill", v.errors);
      if (v.value.round !== nextRound) return this.rejectOutput(forge, job, "grill", [`round must be ${nextRound}`]);
      await forge.postComment(job.ticket_number, renderRound(v.value));
      this.transition(job, "awaiting_reply", { round: nextRound, last_comment_id: maxSeen, station_attempt: 0, note: null });
      return true;
    }

    const v = validateFile(specPath, SpecSchema, "markdown");
    if (!v.ok) return this.rejectOutput(forge, job, "grill", v.errors);
    if (v.value.ticket !== ref) return this.rejectOutput(forge, job, "grill", [`ticket must be "${ref}"`]);
    const hash = sha256(v.raw);
    writeFileSync(join(this.jobDir(job), "spec.md"), v.raw);
    const gate = await forge.postComment(job.ticket_number, renderSpecForApproval(v.value, hash, project.approvers));
    this.transition(job, "awaiting_approval", {
      spec_hash: hash,
      approved_spec_hash: null,
      gate_comment_id: gate,
      last_comment_id: maxSeen,
      station_attempt: 0,
      note: null,
    });
    return true;
  }

  private async plan(project: Project, forge: Forge, job: Job): Promise<boolean> {
    const ws = await this.workspace(project, job);
    const spec = this.approvedSpec(job);
    const recipe = this.recipe(ws);
    if (!recipe.ok) return this.escalateMisconfigured(forge, job, recipe.errors, "planning");

    const { inDir, outDir } = resetIO(ws.path);
    copyFileSync(join(this.jobDir(job), "spec.md"), join(inDir, "spec.md"));
    const brief = renderBrief({
      station: "plan",
      jobId: job.id,
      attempt: job.station_attempt + 1,
      role: READ_ONLY_ROLE,
      skill: loadSkill("plan"),
      inputs: [{ file: ".codeplant/in/spec.md", description: "the approved spec (the contract you plan against)" }],
      outputs: [
        {
          file: ".codeplant/out/plan.md",
          description:
            "YAML frontmatter with `contract: codeplant/0.1`, `approach`, `steps` (id, description, files, covers, tests), `risks`, `assumptions`, `size` {files, est_lines}, optional `split` (see docs/artifact-contract.md §5.3).",
        },
      ],
      doneWhen: ["plan.md matches the contract and every acceptance criterion is covered by a step."],
      notes: this.notes(job),
    });
    const run = await this.runAgent(project, job, "plan", ws, brief);
    if (run.violation) return this.rejectOutput(forge, job, "plan", run.violation);

    const v = validateFile(join(outDir, "plan.md"), PlanSchema, "markdown");
    if (!v.ok) return this.rejectOutput(forge, job, "plan", v.errors);
    const { errors, triggers } = checkPlan(spec, v.value, ws.path, recipe.recipe, project);
    if (errors.length) return this.rejectOutput(forge, job, "plan", errors);
    writeFileSync(join(this.jobDir(job), "plan.md"), v.raw);

    const commentId = await forge.postComment(job.ticket_number, renderPlan(v.value, triggers));
    if (triggers.length) {
      this.transition(job, "awaiting_plan_approval", { gate_comment_id: commentId, station_attempt: 0, note: null });
    } else {
      this.transition(job, "implementing", { station_attempt: 0, note: null });
    }
    return true;
  }

  private async implement(project: Project, forge: Forge, job: Job): Promise<boolean> {
    const ws = await this.workspace(project, job);
    this.approvedSpec(job);
    const plan = this.storedPlan(job);
    const recipe = this.recipe(ws);
    if (!recipe.ok) return this.escalateMisconfigured(forge, job, recipe.errors, "implementing");

    const { inDir, outDir } = resetIO(ws.path);
    const dir = this.jobDir(job);
    copyFileSync(join(dir, "spec.md"), join(inDir, "spec.md"));
    copyFileSync(join(dir, "plan.md"), join(inDir, "plan.md"));
    const inputs = [
      { file: ".codeplant/in/spec.md", description: "the approved spec" },
      { file: ".codeplant/in/plan.md", description: "the approved plan; implement it step by step" },
    ];
    const lastVerify = join(dir, "verify-report.json");
    if (existsSync(lastVerify) && (JSON.parse(readFileSync(lastVerify, "utf8")) as VerifyReport).result !== "pass") {
      copyFileSync(lastVerify, join(inDir, "verify-report.json"));
      inputs.push({ file: ".codeplant/in/verify-report.json", description: "why the previous attempt failed Verify; fix this first" });
    }
    const runs = job.implement_runs + 1;
    const brief = renderBrief({
      station: "implement",
      jobId: job.id,
      attempt: runs,
      role: [
        "You may change repository files to implement the plan.",
        "Never change anything under .codeplant/ (except writing your output), CI configuration, or protected paths outside the plan.",
        "Never delete, skip or weaken existing tests.",
      ],
      skill: loadSkill("implement"),
      inputs,
      outputs: [
        {
          file: ".codeplant/out/implement.json",
          description:
            'JSON: {"contract": "codeplant/0.1", "steps_done": ["S1", …], "tests": [{"ac": "AC-1", "file": "…", "name": "…"}], "notes": "…"}',
        },
      ],
      doneWhen: ["All plan steps are implemented, every automated acceptance criterion has a tagged test, and the full test suite passes."],
      notes: this.notes(job),
    });
    await this.runAgent(project, job, "implement", ws, brief);
    this.deps.store.updateJob(job.id, { implement_runs: runs });

    const report = validateFile(join(outDir, "implement.json"), ImplementReportSchema, "json");
    if (!report.ok) return this.rejectOutput(forge, this.reload(job), "implement", report.errors);
    const changes = await changedFiles(ws.path, ws.baseSha);
    if (!changes.length) return this.rejectOutput(forge, this.reload(job), "implement", ["no repository changes were made"]);
    const violations = checkGuardrails(changes, plan, recipe.recipe);
    if (violations.length) {
      return this.escalate(forge, this.reload(job), "Implement broke codeplant's guardrails; nothing was committed.", violations, "implementing");
    }
    writeFileSync(join(dir, "implement.json"), report.raw);
    await commitAll(ws.path, `codeplant(implement): #${job.ticket_number} run ${runs}`);
    this.transition(this.reload(job), "verifying", { station_attempt: 0, note: null });
    return true;
  }

  private async verify(project: Project, forge: Forge, job: Job): Promise<boolean> {
    const ws = await this.workspace(project, job);
    const report = await runVerify(ws.path);
    writeFileSync(join(this.jobDir(job), "verify-report.json"), JSON.stringify(report, null, 2));
    this.deps.store.appendEvent(job.id, "verify", {
      result: report.result,
      checks: report.checks.map((c) => ({ id: c.id, result: c.result })),
    });

    if (report.result === "pass") {
      this.transition(job, "shipping");
      return true;
    }
    const details = report.checks.filter((c) => c.result === "fail" || c.result === "misconfigured").map((c) => `${c.id}: ${c.summary}`);
    if (report.result === "misconfigured") {
      return this.escalate(forge, job, "Verify is MISCONFIGURED: the recipe does not declare everything the gate needs, so it fails closed.", details, "verifying");
    }
    if (report.signature && report.signature === job.last_failure_signature) {
      return this.escalate(forge, job, "No progress: Verify failed the same way twice in a row.", details, "implementing");
    }
    if (job.repair_attempts >= project.limits.repair_retries) {
      return this.escalate(forge, job, `Verify still fails after ${job.repair_attempts} repair attempt(s).`, details, "implementing");
    }
    this.transition(job, "implementing", {
      repair_attempts: job.repair_attempts + 1,
      last_failure_signature: report.signature ?? null,
      note: `Verify failed (${details.join("; ")}). See .codeplant/in/verify-report.json.`,
    });
    return true;
  }

  private async ship(project: Project, forge: Forge, job: Job): Promise<boolean> {
    const ws = await this.workspace(project, job);
    const dir = this.jobDir(job);
    const spec = this.approvedSpec(job);
    const plan = this.storedPlan(job);
    const implement = ImplementReportSchema.parse(JSON.parse(readFileSync(join(dir, "implement.json"), "utf8")));
    const verify = JSON.parse(readFileSync(join(dir, "verify-report.json"), "utf8")) as VerifyReport;
    const ticket = await forge.getTicket(job.ticket_number);

    await git(ws.path, "push", "--quiet", "-u", project.remote, `${ws.branch}:${ws.branch}`);
    const costUsd = this.deps.store
      .listEvents(job.id)
      .filter((e) => e.type === "agent_run")
      .reduce((sum, e) => sum + (typeof e.data.costUsd === "number" ? e.data.costUsd : 0), 0);
    const cr = await forge.openChangeRequest({
      head: ws.branch,
      base: project.base_branch,
      title: `${ticket.title} (codeplant #${job.ticket_number})`,
      body: renderChangeRequestBody({
        ticketNumber: job.ticket_number,
        spec,
        specHash: job.approved_spec_hash!,
        plan,
        implement,
        verify,
        repairAttempts: job.repair_attempts,
        costUsd,
      }),
    });
    await forge.postComment(job.ticket_number, renderNotice(`### codeplant · change request ready for review\n\n${cr.url}`));
    this.transition(job, "done", { cr_url: cr.url });
    return true;
  }

  // ── helpers ───────────────────────────────────────────────────────────────

  private transition(job: Job, to: JobState, patch: Partial<Job> = {}): Job {
    const updated = this.deps.store.updateJob(job.id, { ...patch, state: to });
    if (job.state !== to) {
      this.deps.store.appendEvent(job.id, "state", { from: job.state, to });
      this.log(`[${job.id}] ${job.state} → ${to}`);
    }
    return updated;
  }

  private reload(job: Job): Job {
    return this.deps.store.getJob(job.id)!;
  }

  private notes(job: Job): string[] {
    return job.note ? job.note.split("\n").filter(Boolean) : [];
  }

  private jobDir(job: Job): string {
    const dir = join(this.deps.config.data_dir, "jobs", job.id);
    mkdirSync(dir, { recursive: true });
    return dir;
  }

  private async workspace(project: Project, job: Job): Promise<Workspace> {
    if (job.worktree && job.branch && job.base_sha && existsSync(job.worktree)) {
      return { path: job.worktree, branch: job.branch, baseSha: job.base_sha };
    }
    const ws = await ensureWorktree(project, this.deps.config.data_dir, job.id, job.ticket_number);
    this.deps.store.updateJob(job.id, { worktree: ws.path, branch: ws.branch, base_sha: ws.baseSha });
    return ws;
  }

  private recipe(ws: Workspace): { ok: true; recipe: Recipe } | { ok: false; errors: string[] } {
    return loadRecipe(ws.path);
  }

  /** The approved spec, checked against the hash the approver signed off. */
  private approvedSpec(job: Job): Spec {
    const raw = readFileSync(join(this.jobDir(job), "spec.md"), "utf8");
    if (!job.approved_spec_hash || sha256(raw) !== job.approved_spec_hash) {
      throw new Error("the stored spec does not match the approved spec hash");
    }
    const v = SpecSchema.safeParse(parseFrontmatter(raw).data);
    if (!v.success) throw new Error("the approved spec no longer validates");
    return v.data;
  }

  private storedPlan(job: Job): Plan {
    const v = validateFile(join(this.jobDir(job), "plan.md"), PlanSchema, "markdown");
    if (!v.ok) throw new Error(`stored plan is invalid: ${v.errors.join("; ")}`);
    return v.value;
  }

  private async runAgent(
    project: Project,
    job: Job,
    station: StationName,
    ws: Workspace,
    brief: string,
  ): Promise<{ violation?: string[] }> {
    const readOnly = station !== "implement";
    writeFileSync(join(ws.path, ".codeplant", "in", "brief.md"), brief);
    const runDir = this.nextRunDir(job, station);
    const result = await this.deps.driver(project).run({
      station,
      workspace: ws.path,
      readOnly,
      timeoutMs: project.limits.station_timeout_seconds * 1000,
      budgetUsd: project.limits.station_budget_usd,
      logPath: join(runDir, "agent.log"),
    });
    this.deps.store.appendEvent(job.id, "agent_run", { station, driver: this.deps.driver(project).name, ...result });
    archiveRun(ws.path, runDir);
    if (readOnly) {
      const touched = await uncommittedFiles(ws.path);
      if (touched.length) {
        await discardUncommitted(ws.path);
        return { violation: [`read-only station modified repository files (discarded): ${touched.join(", ")}`] };
      }
    }
    return {};
  }

  private nextRunDir(job: Job, station: StationName): string {
    const runs = join(this.jobDir(job), "runs");
    mkdirSync(runs, { recursive: true });
    const n = readdirSync(runs).length + 1;
    return join(runs, `${String(n).padStart(3, "0")}-${station}`);
  }

  /** Invalid output: retry the station with the errors as guidance, then escalate. */
  private async rejectOutput(forge: Forge, job: Job, station: StationName, errors: string[]): Promise<boolean> {
    this.deps.store.appendEvent(job.id, "output_rejected", { station, errors });
    const attempt = job.station_attempt + 1;
    const project = this.deps.config.projects.find((p) => p.id === job.project_id)!;
    if (attempt > project.limits.station_retries) {
      return this.escalate(forge, job, `The ${station} station did not produce valid output after ${attempt} attempt(s).`, errors, job.state);
    }
    this.deps.store.updateJob(job.id, {
      station_attempt: attempt,
      note: ["Your previous output was rejected by codeplant:", ...errors].join("\n"),
    });
    return true;
  }

  private async escalateMisconfigured(forge: Forge, job: Job, errors: string[], resume: JobState): Promise<boolean> {
    return this.escalate(forge, job, "The repo's codeplant recipe is MISCONFIGURED, so this gate fails closed.", errors, resume);
  }

  private async escalate(forge: Forge, job: Job, reason: string, details: string[], resume: JobState): Promise<boolean> {
    const gate = await forge.postComment(job.ticket_number, renderEscalation(reason, details));
    this.deps.store.appendEvent(job.id, "escalated", { reason, details, resume });
    this.transition(job, "escalated", { resume_state: resume, escalation_reason: reason, gate_comment_id: gate });
    return true;
  }
}
