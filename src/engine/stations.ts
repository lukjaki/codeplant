import { copyFileSync, cpSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import { loadSkill, renderBrief, type UntrustedBlock } from "../brief.js";
import { checkGuardrails, checkPlan, guardedConflicts } from "../checks.js";
import type { StationAgentKey } from "../config.js";
import { isCodeplantComment } from "../commands.js";
import {
  DeclineSchema,
  type Holdout,
  HoldoutSchema,
  type ImplementReport,
  ImplementReportSchema,
  type Plan,
  PlanSchema,
  type Repro,
  ReproSchema,
  ResolveSchema,
  type ReviewFinding,
  ReviewFindingsSchema,
  RoundSchema,
  SpecSchema,
  type VerifyReport,
} from "../contract/schemas.js";
import { validateFile } from "../contract/validate.js";
import { TEST_FILE } from "../diff.js";
import type { StationName } from "../drivers/types.js";
import { isOn } from "../flags.js";
import { replaceInOrder } from "../plan/order.js";
import { inheritedPriority } from "../priority.js";
import { loadRecipe, type Recipe } from "../recipe.js";
import {
  renderChangeRequestBody,
  renderDecline,
  renderNotice,
  renderPartTicket,
  renderPlan,
  renderRepro,
  renderRound,
  renderSpecForApproval,
} from "../render.js";
import type { Job } from "../store/types.js";
import { exec, git, tail } from "../util/exec.js";
import { type FullVerifyInput, runFullVerify, signature } from "../verify.js";
import {
  abortRebase,
  changedFiles,
  commitAll,
  continueRebase,
  discardUncommitted,
  filesWithConflictMarkers,
  headSha,
  resetIO,
  stageFiles,
  startRebase,
  statusByPath,
  uncommittedFiles,
  unmergedFiles,
} from "../workspace.js";
import { proposeAttribution } from "./attribution.js";
import { type Ctx, READ_ONLY_ROLE, sha256 } from "./ctx.js";
import { jobTicket, syncTicketStatus } from "./ticket-status.js";
import { inSetPhase, maybePostSplitGate } from "./split-gate.js";

const KNOWLEDGE_HINT = "Read .codeplant/knowledge/ (glossary, ADRs, conventions, examples) if it exists, and follow it.";

const FLAG_INPUT = ".codeplant/in/feature-flags.md";

/**
 * Brief lines for a job that works on a feature flag: building a split feature behind it, or
 * removing it after release. Copies the recipe's flag guide into the job's inputs.
 */
function flagBrief(job: Job, recipe: Recipe, inDir: string): { role: string[]; inputs: { file: string; description: string }[] } {
  const flag = job.feature_flag;
  if (!flag || !recipe.feature_flags) return { role: [], inputs: [] };
  writeFileSync(join(inDir, "feature-flags.md"), recipe.feature_flags.guide);
  const inputs = [{ file: FLAG_INPUT, description: "how this repo declares, checks, enables (in tests) and removes feature flags" }];
  if (job.flag_removal) {
    return {
      role: [
        `Every part of this feature has merged behind the feature flag \`${flag}\`, and an approver released it. Your job: remove the flag.`,
        `Delete the flag's definition, every check of it and the code path for the flag being off, and make tests stop turning it on. Behaviour must be what it was with \`${flag}\` on. Every criterion must keep passing.`,
      ],
      inputs,
    };
  }
  return {
    role: [
      `This feature ships in several change requests behind the feature flag \`${flag}\` (off by default). Gate everything this change adds behind it, following ${FLAG_INPUT}; declare the flag if it does not exist yet.`,
      `With \`${flag}\` off, behaviour must be exactly as before: codeplant runs the base branch's own tests against this change with the flag off. Tests for the new behaviour must turn \`${flag}\` on themselves.`,
    ],
    inputs,
  };
}

// ── Grill ──────────────────────────────────────────────────────────────────

export async function grill(ctx: Ctx, job: Job): Promise<boolean> {
  const project = ctx.project(job);
  const forge = ctx.forge(job);
  const ws = await ctx.workspace(job);
  const ticket = await forge.getTicket(job.ticket_number);
  const comments = await forge.listComments(job.ticket_number, job.comment_floor ?? 0);
  const maxSeen = comments.reduce((m, c) => Math.max(m, c.id), job.last_comment_id);
  const allowed = (a: string) => project.approvers.includes(a) || project.trigger_allowlist.includes(a);

  const untrusted: UntrustedBlock[] = [{ source: `ticket #${ticket.number}`, author: ticket.author, content: `# ${ticket.title}\n\n${ticket.body}` }];
  for (const c of comments) {
    if (isCodeplantComment(c.body)) untrusted.push({ source: "earlier codeplant comment", author: "codeplant", content: c.body });
    else if (allowed(c.author)) untrusted.push({ source: `reply (comment ${c.id})`, author: c.author, content: c.body });
  }

  const { inDir, outDir } = resetIO(ws.path);
  const currentSpec = join(ctx.specDir(job), "spec.md");
  const revising = !!job.spec_hash && existsSync(currentSpec);
  if (revising) copyFileSync(currentSpec, join(inDir, "current-spec.md"));
  const nextRound = job.round + 1;
  const ref = forge.ticketRef(job.ticket_number);
  const brief = renderBrief({
    station: "grill",
    jobId: job.id,
    attempt: job.station_attempt + 1,
    role: [...READ_ONLY_ROLE, `This ticket is ${ref}. Rounds already posted: ${job.round}.`, KNOWLEDGE_HINT],
    skill: loadSkill("grill"),
    inputs: revising ? [{ file: ".codeplant/in/current-spec.md", description: "the spec written earlier; an approver asked to revise it" }] : [],
    outputs: [
      { file: ".codeplant/out/round.md", description: `if decisions remain: frontmatter with \`contract: codeplant/0.1\`, \`round: ${nextRound}\`, \`self_answered\`, \`questions\`.` },
      { file: ".codeplant/out/spec.md", description: `if nothing is left to decide: the spec frontmatter with \`ticket: "${ref}"\`, \`work_type\`, \`intent\`, scope, \`decisions\`, \`acceptance_criteria\` (and \`repro\` for bugs).` },
      { file: ".codeplant/out/decline.json", description: 'only if the ticket clearly does not fit an automated factory (far too large, needs access you lack, not a code change): {"contract":"codeplant/0.1","reasons":[…]}.' },
    ],
    doneWhen: ["Exactly one of round.md, spec.md or decline.json exists in .codeplant/out/ and matches the contract."],
    notes: ctx.notes(job),
    untrusted,
  });
  const run = await ctx.runAgent(job, "grill", ws.path, brief, { readOnly: true });
  if (run.violation) return ctx.rejectOutput(job, "grill", run.violation);

  const outputs = ["round.md", "spec.md", "decline.json"].filter((f) => existsSync(join(outDir, f)));
  if (outputs.length !== 1) return ctx.rejectOutput(job, "grill", ["write exactly one of round.md, spec.md or decline.json"]);

  if (outputs[0] === "decline.json") {
    const v = validateFile(join(outDir, "decline.json"), DeclineSchema, "json");
    if (!v.ok) return ctx.rejectOutput(job, "grill", v.errors);
    await forge.postComment(job.ticket_number, renderDecline(v.value.reasons));
    await ctx.transition(job, "declined", { escalation_reason: v.value.reasons.join("; ") });
    return true;
  }
  if (outputs[0] === "round.md") {
    const v = validateFile(join(outDir, "round.md"), RoundSchema, "markdown");
    if (!v.ok) return ctx.rejectOutput(job, "grill", v.errors);
    if (v.value.round !== nextRound) return ctx.rejectOutput(job, "grill", [`round must be ${nextRound}`]);
    await forge.postComment(job.ticket_number, renderRound(v.value));
    await ctx.transition(job, "awaiting_reply", { round: nextRound, last_comment_id: maxSeen, station_attempt: 0, note: null });
    return true;
  }
  const v = validateFile(join(outDir, "spec.md"), SpecSchema, "markdown");
  if (!v.ok) return ctx.rejectOutput(job, "grill", v.errors);
  if (v.value.ticket !== ref) return ctx.rejectOutput(job, "grill", [`ticket must be "${ref}"`]);
  // An e2e criterion the repo cannot run would fail Verify closed later; catch it while writing the spec.
  const grillRecipe = loadRecipe(ws.path);
  const noE2e = grillRecipe.ok && !grillRecipe.recipe.commands.e2e;
  const e2e = noE2e ? v.value.acceptance_criteria.filter((a) => a.verification === "e2e").map((a) => a.id) : [];
  if (e2e.length) {
    return ctx.rejectOutput(job, "grill", [
      `${e2e.join(", ")} use \`e2e\`, but this repo's recipe has no \`commands.e2e\`, so nothing can run them. Use \`automated-test\` when a test can check the behaviour, otherwise \`manual-check\`.`,
    ]);
  }
  const hash = sha256(v.raw);
  if (job.spec_hash && job.spec_hash !== hash) {
    // Holdout tests were written from the old spec; the next Implement must get fresh ones.
    rmSync(join(ctx.jobDir(job), "holdout.json"), { force: true });
    rmSync(join(ctx.jobDir(job), "holdout"), { recursive: true, force: true });
  }
  writeFileSync(join(ctx.specDir(job), "spec.md"), v.raw);
  const gate = await forge.postComment(job.ticket_number, renderSpecForApproval(v.value, hash, project.approvers));
  await ctx.transition(job, "awaiting_approval", {
    spec_hash: hash,
    approved_spec_hash: null,
    work_type: v.value.work_type,
    gate_comment_id: gate,
    last_comment_id: maxSeen,
    station_attempt: 0,
    note: null,
  });
  return true;
}

// ── Reproduce (bugs) ───────────────────────────────────────────────────────

export async function reproduce(ctx: Ctx, job: Job): Promise<boolean> {
  const forge = ctx.forge(job);
  const ws = await ctx.workspace(job);
  const spec = ctx.approvedSpec(job);
  const recipe = loadRecipe(ws.path);
  if (!recipe.ok) return ctx.escalate(job, "The repo's codeplant recipe is MISCONFIGURED.", recipe.errors, "reproducing");
  if (!recipe.recipe.commands.test_select) {
    return ctx.escalate(job, "Reproduce needs commands.test_select in the recipe (fails closed).", [], "reproducing");
  }

  const { inDir, outDir } = resetIO(ws.path);
  copyFileSync(join(ctx.specDir(job), "spec.md"), join(inDir, "spec.md"));
  const brief = renderBrief({
    station: "reproduce",
    jobId: job.id,
    attempt: job.station_attempt + 1,
    role: ["You may add or change test files only. Never change production code.", KNOWLEDGE_HINT],
    skill: loadSkill("reproduce"),
    inputs: [{ file: ".codeplant/in/spec.md", description: "the approved bug spec, including its repro section" }],
    outputs: [
      {
        file: ".codeplant/out/repro.json",
        description: `{"contract":"codeplant/0.1","mode":"automated","ac":"AC-n","test":{"file":"…","name":"AC-n …","expected_failure":"text that appears in the failure output"}} — or mode "manual" with {"manual":{"steps":[…],"hypothesis":"…"}} only if an automated test is truly impractical.`,
      },
      { file: "(test file)", description: "for automated mode, the failing test itself, at the path given in repro.json" },
    ],
    doneWhen: ["The test fails on the current code, for the reason described in the spec."],
    notes: ctx.notes(job),
  });
  await ctx.runAgent(job, "reproduce", ws.path, brief, { readOnly: false });

  const v = validateFile(join(outDir, "repro.json"), ReproSchema, "json");
  if (!v.ok) {
    await discardUncommitted(ws.path);
    return ctx.rejectOutput(job, "reproduce", v.errors);
  }
  const repro = v.value;
  if (!spec.acceptance_criteria.some((a) => a.id === repro.ac)) {
    await discardUncommitted(ws.path);
    return ctx.rejectOutput(job, "reproduce", [`${repro.ac} is not in the spec`]);
  }
  const touched = await uncommittedFiles(ws.path);
  const nonTest = touched.filter((f) => !TEST_FILE.test(f));
  if (nonTest.length) {
    await discardUncommitted(ws.path);
    return ctx.rejectOutput(job, "reproduce", [`only test files may change; also changed: ${nonTest.join(", ")}`]);
  }

  if (repro.mode === "manual") {
    await discardUncommitted(ws.path);
    writeFileSync(join(ctx.jobDir(job), "repro.json"), v.raw);
    const gate = await forge.postComment(job.ticket_number, renderRepro(repro));
    await ctx.transition(job, "awaiting_repro_confirmation", { gate_comment_id: gate, station_attempt: 0, note: null });
    return true;
  }

  const cmd = recipe.recipe.commands.test_select.replaceAll("{tag}", repro.ac);
  const run = await ctx.shellRun(job);
  if (recipe.recipe.commands.install) await run(recipe.recipe.commands.install, ws.path, recipe.recipe.timeouts.command_seconds * 1000, "egress");
  const r = await run(cmd, ws.path, recipe.recipe.timeouts.command_seconds * 1000, "none");
  const output = `${r.stdout}\n${r.stderr}`;
  if (r.code === 0) {
    await discardUncommitted(ws.path);
    return ctx.rejectOutput(job, "reproduce", [`the test passes on the current code, so it does not reproduce the bug (\`${cmd}\`)`]);
  }
  if (!output.includes(repro.test!.expected_failure)) {
    await discardUncommitted(ws.path);
    return ctx.rejectOutput(job, "reproduce", [
      `the test fails, but not for the expected reason: "${repro.test!.expected_failure}" does not appear in the output`,
      `output tail: ${tail(output.trim(), 15)}`,
    ]);
  }
  await commitAll(ws.path, `codeplant(reproduce): failing test for #${job.ticket_number}`);
  writeFileSync(join(ctx.jobDir(job), "repro.json"), v.raw);
  await forge.postComment(job.ticket_number, renderRepro(repro));
  try {
    await proposeAttribution(ctx, job, ws.path, repro, recipe.recipe);
  } catch (e) {
    await ctx.event(job, "attribution", { status: "failed", error: (e as Error).message });
  }
  await ctx.transition(job, "planning", { station_attempt: 0, note: null });
  return true;
}

// ── Plan ───────────────────────────────────────────────────────────────────

export async function plan(ctx: Ctx, job: Job): Promise<boolean> {
  const project = ctx.project(job);
  const forge = ctx.forge(job);
  const ws = await ctx.workspace(job);
  const spec = ctx.approvedSpec(job);
  const recipe = loadRecipe(ws.path);
  if (!recipe.ok) return ctx.escalate(job, "The repo's codeplant recipe is MISCONFIGURED.", recipe.errors, "planning");
  const acIds = ctx.acIds(job, spec);

  const { inDir, outDir } = resetIO(ws.path);
  copyFileSync(join(ctx.specDir(job), "spec.md"), join(inDir, "spec.md"));
  const scope = job.flag_removal
    ? [`Plan ONLY the removal of the feature flag \`${job.feature_flag}\`; it must cover ${acIds.join(", ")} (all must keep passing). Do not propose a split.`]
    : job.ac_ids
      ? [`Plan ONLY for ${acIds.join(", ")}; other criteria are handled by sibling change requests. Do not propose a split.`]
      : [];
  const flags = flagBrief(job, recipe.recipe, inDir);
  const parentSplit = await parentSplitRole(ctx, job);
  const splitHint =
    !job.ac_ids && spec.work_type === "feature"
      ? [
          recipe.recipe.feature_flags
            ? "If you propose a split, the change requests ship behind one feature flag: name it in `flag` (see the repo's feature_flags guide in .codeplant/recipe.yml) and give each split group its own `size`."
            : "If you propose a split, give each split group its own `size`.",
        ]
      : [];
  const brief = renderBrief({
    station: "plan",
    jobId: job.id,
    attempt: job.station_attempt + 1,
    role: [
      ...READ_ONLY_ROLE,
      KNOWLEDGE_HINT,
      "List every file each step needs, including any under .codeplant/ (recipe, config, knowledge). Agents may never change .codeplant/, so codeplant hands such a plan to a human before anyone implements it.",
      ...scope,
      ...flags.role,
      ...parentSplit,
      ...splitHint,
    ],
    skill: loadSkill("plan"),
    inputs: [{ file: ".codeplant/in/spec.md", description: "the approved spec" }, ...flags.inputs],
    outputs: [{ file: ".codeplant/out/plan.md", description: "frontmatter: `contract`, `approach`, `steps` (id, description, files, covers, tests), `risks`, `assumptions`, `size`, optional `split` (groups with `acs`, `depends_on`, `size`) and `flag`." }],
    doneWhen: [`Every acceptance criterion in scope (${acIds.join(", ")}) is covered by a step.`],
    notes: ctx.notes(job),
  });
  const run = await ctx.runAgent(job, "plan", ws.path, brief, { readOnly: true });
  if (run.violation) return ctx.rejectOutput(job, "plan", run.violation);

  const v = validateFile(join(outDir, "plan.md"), PlanSchema, "markdown");
  if (!v.ok) return ctx.rejectOutput(job, "plan", v.errors);
  const scopedSpec = { ...spec, acceptance_criteria: spec.acceptance_criteria.filter((a) => acIds.includes(a.id)) };
  const { errors, triggers, humanOnly } = checkPlan(scopedSpec, v.value, ws.path, recipe.recipe, project);
  if (humanOnly.length) {
    const acs = v.value.steps.filter((s) => s.files.some((f) => humanOnly.some((h) => f.endsWith(h)))).flatMap((s) => s.covers);
    return ctx.escalate(
      job,
      "The plan needs changes under .codeplant/, which agents may not make, so implementation cannot succeed.",
      [
        `files: ${humanOnly.join(", ")}`,
        ...(acs.length ? [`criteria that need them: ${[...new Set(acs)].join(", ")}`] : []),
        "Make the change yourself on the base branch and comment /replan, or /abandon and re-scope the ticket without it.",
      ],
      "planning",
    );
  }
  if (job.ac_ids && v.value.split.length) errors.push("split jobs must not split again");
  if (v.value.split.length) {
    const grouped = v.value.split.flatMap((g) => g.acs);
    const missing = acIds.filter((a) => !grouped.includes(a));
    const dup = grouped.filter((a, i) => grouped.indexOf(a) !== i);
    if (missing.length) errors.push(`split does not assign ${missing.join(", ")}`);
    if (dup.length) errors.push(`split assigns ${[...new Set(dup)].join(", ")} more than once`);
    v.value.split.forEach((g, i) => g.depends_on.forEach((d) => (d < 0 || d >= i) && errors.push(`split group ${i} depends on invalid group ${d}`)));
  }
  // A feature that splits ships behind a flag, so each change request can merge with it switched off.
  const needsFlag = !job.ac_ids && spec.work_type === "feature" && v.value.split.length > 1;
  if (needsFlag && !recipe.recipe.feature_flags) {
    return ctx.escalate(
      job,
      `The plan splits this feature into ${v.value.split.length} change requests, which ship behind a feature flag, but the recipe does not say how this repo does feature flags.`,
      [
        "Add `feature_flags.guide` to .codeplant/recipe.yml on the base branch: how to declare a flag (off by default), check it in code, turn it on in a test, and remove it.",
        "Then comment /retry to plan again.",
      ],
      "planning",
    );
  }
  if (needsFlag && !v.value.flag) errors.push("a feature that splits ships behind a feature flag: name it in `flag`");
  if (errors.length) return ctx.rejectOutput(job, "plan", errors);
  writeFileSync(join(ctx.jobDir(job), "plan.md"), v.raw);

  if (isOn("sub_issues")) {
    if (!job.ac_ids && v.value.split.length > 1) return splitJob(ctx, await ctx.store.updateJob(job.id, { plan_triggers: triggers }), v.value);
    if (job.sub_issue != null && !job.flag_removal) return partPlanned(ctx, job, v.value, triggers);
  }
  if (v.value.split.length > 1 && !triggers.length) return splitJob(ctx, job, v.value);
  const commentId = await forge.postComment(jobTicket(job), renderPlan(v.value, triggers));
  await ctx.transition(job, triggers.length ? "awaiting_plan_approval" : "implementing", {
    gate_comment_id: triggers.length ? commentId : job.gate_comment_id,
    station_attempt: 0,
    note: null,
  });
  return true;
}

/**
 * A part with a sub-issue wrote a valid plan (`sub_issues` on). It always waits at a gate: in the
 * set phase the parent's summary is the gate, after set approval its own plan on the sub-issue is.
 */
async function partPlanned(ctx: Ctx, job: Job, plan: Plan, triggers: string[]): Promise<boolean> {
  const setPhase = await inSetPhase(ctx, job);
  const waiting = setPhase
    ? "This part waits for the approval of the whole split on the parent ticket."
    : "Approvers: comment `/approve-plan` here to start this part, or `/replan <guidance>`.";
  const commentId = await ctx.forge(job).postComment(jobTicket(job), renderPlan(plan, triggers, waiting));
  await ctx.transition(job, "awaiting_plan_approval", { gate_comment_id: commentId, plan_triggers: triggers, plan_approved: false, station_attempt: 0, note: null });
  if (setPhase) {
    const parent = await ctx.store.getJob(job.parent_job_id!);
    if (parent) await maybePostSplitGate(ctx, parent);
  }
  return true;
}

/**
 * Brief lines for a part job (`sub_issues` on): the whole parent split, so the part plans with
 * the other groups in view. Empty for a top-level job and for a flag-removal job.
 */
async function parentSplitRole(ctx: Ctx, job: Job): Promise<string[]> {
  if (!isOn("sub_issues") || !job.parent_job_id || job.flag_removal) return [];
  const parent = await ctx.store.getJob(job.parent_job_id);
  if (!parent) return [];
  const plan = ctx.storedPlan(parent);
  if (!plan.split.length) return [];
  const ids = plan.split.map((_, i) => `${parent.id}-${String.fromCharCode(97 + i)}`);
  return [
    `This job is the part \`${job.id}\` of a split of \`${parent.id}\`. The parent split has these groups, in order:`,
    ...plan.split.map((g, i) => `Group \`${ids[i]}\`: ${g.acs.join(", ")}${g.depends_on.length ? ` (after ${g.depends_on.map((d) => `\`${ids[d]}\``).join(", ")})` : ""}.`),
    ...(job.feature_flag ? [`Every part ships behind the feature flag \`${job.feature_flag}\`.`] : []),
  ];
}

/**
 * Split one job into sibling change requests (ADR-0015); independent ones run in parallel.
 * A feature's children ship behind the plan's flag (ADR-0021). Runs straight after Plan, or on
 * `/approve-plan` when the plan needed a human check first.
 */
export async function splitJob(ctx: Ctx, job: Job, plan: Plan): Promise<boolean> {
  const groups = plan.split;
  const flag = job.work_type === "feature" ? (plan.flag ?? null) : null;
  const ids = groups.map((_, i) => `${job.id}-${String.fromCharCode(97 + i)}`);
  if (isOn("sub_issues")) {
    await splitIntoSubIssues(ctx, job, groups, ids, flag);
    return finishSplit(ctx, job, groups, ids, flag);
  }
  for (const [i, g] of groups.entries()) {
    await ctx.store.createJob(job.project_id, job.ticket_number, {
      id: ids[i],
      state: "planning",
      work_type: job.work_type,
      parent_job_id: job.id,
      ac_ids: g.acs,
      feature_flag: flag,
      depends_on: g.depends_on.map((d) => ids[d]!),
      spec_hash: job.spec_hash,
      approved_spec_hash: job.approved_spec_hash,
      last_comment_id: job.last_comment_id,
      branch: `${job.branch ?? `codeplant/${job.ticket_number}`}-${String.fromCharCode(97 + i)}`,
      ...inheritedPriority(job),
    });
  }
  return finishSplit(ctx, job, groups, ids, flag);
}

/**
 * The `sub_issues` split: one forge ticket for each group, linked to the parent as a sub-issue,
 * then the part job that owns it. A retry skips groups whose part job exists, so it creates no duplicate.
 */
async function splitIntoSubIssues(ctx: Ctx, job: Job, groups: Plan["split"], ids: string[], flag: string | null): Promise<void> {
  const forge = ctx.forge(job);
  const project = ctx.project(job);
  const spec = ctx.approvedSpec(job);
  const parent = await forge.getTicket(job.ticket_number);
  const parentRef = forge.ticketRef(job.ticket_number);
  for (const [i, g] of groups.entries()) {
    const id = ids[i]!;
    if (await ctx.store.getJob(id)) continue;
    const letter = String.fromCharCode(97 + i);
    const criteria = spec.acceptance_criteria.filter((a) => g.acs.includes(a.id));
    const ticket = await forge.createTicket({
      title: `${parent.title} (part ${letter})`,
      body: renderPartTicket(parentRef, id, criteria),
      labels: [project.trigger_label],
    });
    await forge.linkSubIssue(job.ticket_number, ticket.number);
    const part = await ctx.store.createJob(job.project_id, job.ticket_number, {
      id,
      state: "planning",
      work_type: job.work_type,
      parent_job_id: job.id,
      ac_ids: g.acs,
      feature_flag: flag,
      depends_on: g.depends_on.map((d) => ids[d]!),
      spec_hash: job.spec_hash,
      approved_spec_hash: job.approved_spec_hash,
      last_comment_id: job.last_comment_id,
      branch: `${job.branch ?? `codeplant/${job.ticket_number}`}-${letter}`,
      sub_issue: ticket.number,
      ...inheritedPriority(job),
    });
    await syncTicketStatus(ctx, part, part.state);
  }
}

async function finishSplit(ctx: Ctx, job: Job, groups: Plan["split"], ids: string[], flag: string | null): Promise<boolean> {
  await ctx.event(job, "split", { children: ids, ...(flag ? { flag } : {}) });
  if (isOn("production_plan")) await ctx.store.savePlan(replaceInOrder(await ctx.store.getPlan(job.project_id), job.id, ids));
  const notice = await ctx.forge(job).postComment(
    job.ticket_number,
    renderNotice(
      [
        "### codeplant · split into separate change requests",
        "",
        ...groups.map((g, i) => `- \`${ids[i]}\`: ${g.acs.join(", ")}${g.depends_on.length ? ` (after ${g.depends_on.map((d) => ids[d]).join(", ")})` : ""}`),
        ...(flag
          ? [
              "",
              `Each one merges behind the feature flag \`${flag}\`, switched off, so the base branch never holds a half-built feature that users can see.`,
              "When all of them have merged, comment `/release` to remove the flag.",
            ]
          : []),
        ...(isOn("sub_issues") ? ["", "Every part plans now. When every part has a valid plan, codeplant posts one summary here for approval."] : []),
      ].join("\n"),
    ),
  );
  if (isOn("sub_issues")) {
    await ctx.transition(job, "awaiting_plan_approval", { note: null, feature_flag: flag, gate_comment_id: notice, station_attempt: 0 });
    return true;
  }
  await ctx.transition(job, "done", { note: null, feature_flag: flag });
  return true;
}

// ── Holdout tests ──────────────────────────────────────────────────────────

const HOLDOUT_REWRITE_ROLE =
  "This is a rewrite. The earlier holdout tests failed the same way twice, and the cause may be in the tests themselves (a test that waits for something that never happens, a wrong setup, an assumption the spec does not make). Check each earlier test against the spec. Keep every check the spec supports, as strict as before, and fix only what is wrong in the test. Never weaken a check just because it failed.";

async function writeHoldout(ctx: Ctx, job: Job): Promise<boolean> {
  const ws = await ctx.workspace(job);
  const dir = ctx.scratch(job, "holdout");
  await exec("git", ["worktree", "remove", "--force", dir], { cwd: ws.path });
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  await git(ws.path, "worktree", "add", "--detach", "--force", dir, ws.baseSha);
  try {
    const { inDir, outDir } = resetIO(dir);
    copyFileSync(join(ctx.specDir(job), "spec.md"), join(inDir, "spec.md"));
    copyFileSync(join(ctx.jobDir(job), "plan.md"), join(inDir, "plan.md"));
    const spec = ctx.approvedSpec(job);
    const acIds = ctx.acIds(job, spec).filter((id) => spec.acceptance_criteria.find((a) => a.id === id)?.verification !== "review-only");
    const recipe = loadRecipe(ws.path);
    const flags = recipe.ok ? flagBrief(job, recipe.recipe, inDir) : { role: [], inputs: [] };
    const previous = join(ctx.jobDir(job), "holdout.prev");
    const rewrite = existsSync(previous);
    if (rewrite) {
      cpSync(previous, join(inDir, "previous-holdout"), { recursive: true });
      copyFileSync(join(ctx.jobDir(job), "holdout-failures.md"), join(inDir, "holdout-failures.md"));
    }
    const brief = renderBrief({
      station: "holdout",
      jobId: job.id,
      attempt: job.station_attempt + 1,
      role: [
        ...READ_ONLY_ROLE,
        "Write tests into .codeplant/out/holdout/ at the repo-relative path each test should have.",
        ...(flags.role.length ? [`The feature ships behind the flag \`${job.feature_flag}\`, off by default: every test must turn it on itself, following ${FLAG_INPUT}.`] : []),
        ...(rewrite ? [HOLDOUT_REWRITE_ROLE] : []),
      ],
      skill: loadSkill("holdout"),
      inputs: [
        { file: ".codeplant/in/spec.md", description: "the approved spec" },
        { file: ".codeplant/in/plan.md", description: "the approved plan (for file and API names)" },
        ...flags.inputs,
        ...(rewrite
          ? [
              { file: ".codeplant/in/previous-holdout/", description: "the earlier holdout tests, which failed the same way twice" },
              { file: ".codeplant/in/holdout-failures.md", description: "how they failed" },
            ]
          : []),
      ],
      outputs: [
        { file: ".codeplant/out/holdout.json", description: `{"contract":"codeplant/0.1","tests":[{"ac":"AC-n","file":"<repo-relative path>","name":"AC-n …"}]} covering ${acIds.join(", ")}` },
        { file: ".codeplant/out/holdout/<path>", description: "each test file, mirrored under holdout/" },
      ],
      doneWhen: ["Every in-scope automated criterion has at least one holdout test."],
      notes: ctx.notes(job),
    });
    const run = await ctx.runAgent(job, "holdout", dir, brief, { readOnly: true });
    if (run.violation) return ctx.rejectOutput(job, "holdout", run.violation);
    const v = validateFile(join(outDir, "holdout.json"), HoldoutSchema, "json");
    if (!v.ok) return ctx.rejectOutput(job, "holdout", v.errors);
    const missing = v.value.tests.filter((t) => !existsSync(join(outDir, "holdout", t.file))).map((t) => t.file);
    if (missing.length) return ctx.rejectOutput(job, "holdout", [`missing holdout files: ${missing.join(", ")}`]);
    const target = join(ctx.jobDir(job), "holdout");
    rmSync(target, { recursive: true, force: true });
    cpSync(join(outDir, "holdout"), target, { recursive: true });
    writeFileSync(join(ctx.jobDir(job), "holdout.json"), v.raw);
    await ctx.event(job, "holdout", { tests: v.value.tests.length });
    await ctx.store.updateJob(job.id, { station_attempt: 0, note: job.note });
    return true;
  } finally {
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: ws.path });
  }
}

// ── Implement ──────────────────────────────────────────────────────────────

export async function implement(ctx: Ctx, job: Job): Promise<boolean> {
  const project = ctx.project(job);
  if (isOn("overlap_hold")) {
    const fresh = await freshBase(ctx, job);
    if (!fresh.ok) return fresh.handled;
    job = fresh.job;
  }
  // Holdout tests are written first, in a separate worktree Implement never sees.
  // Removing a released flag changes no behaviour: the feature's own tests are the check.
  if (project.holdout.enabled && !job.flag_removal && !existsSync(join(ctx.jobDir(job), "holdout.json"))) return writeHoldout(ctx, job);

  // The review-queue cap is enforced by the scheduler (Engine.runnable).
  const ws = await ctx.workspace(job);
  if (job.cr_number) {
    const rebased = await rebaseWithResolution(ctx, job, ws.path);
    if (!rebased.ok) return rebased.handled;
    job = rebased.job;
  } else if (job.base_sha) {
    // A human may have rebased the branch (say, to resolve a conflict) before it has a change
    // request. Verify must diff against the base the branch sits on now, or everything the base
    // gained in between counts as this job's change.
    await exec("git", ["fetch", project.remote, project.base_branch], { cwd: ws.path, timeoutMs: 120_000 });
    const sitsOn = await git(ws.path, "merge-base", "HEAD", `${project.remote}/${project.base_branch}`);
    if (sitsOn && sitsOn !== job.base_sha) job = await ctx.store.updateJob(job.id, { base_sha: sitsOn });
  }
  if (project.best_of > 1 && job.implement_runs === 0) return bestOf(ctx, job, project.best_of);

  const result = await implementOnce(ctx, job, ws.path);
  if (result.kind === "rejected") return result.handled;
  await ctx.transition(await ctx.reload(job), "verifying", { station_attempt: 0, note: null });
  return true;
}

/**
 * Flag `overlap_hold`: a job held for an overlap may wait while the base branch moves on. Before
 * its first Implement run, move the branch onto the current base, so the holdout tests and
 * Implement both start from it. This runs once: before the holdout tests exist, or right before
 * Implement when there are no holdout tests. A conflict escalates as the rebase path does.
 */
async function freshBase(ctx: Ctx, job: Job): Promise<RebaseOutcome> {
  if (job.implement_runs !== 0 || job.cr_number) return { ok: true, job };
  const project = ctx.project(job);
  const holdout = project.holdout.enabled && !job.flag_removal;
  if (holdout && existsSync(join(ctx.jobDir(job), "holdout.json"))) return { ok: true, job };
  const ws = await ctx.workspace(job);
  return rebaseWithResolution(ctx, await ctx.reload(job), ws.path);
}

// ── Rebase conflicts ───────────────────────────────────────────────────────

const REBASE_REASON = "The job branch no longer rebases cleanly onto the base branch.";
const DIFF_LIMIT = 50_000;

export interface ResolveBriefInput {
  jobId: string;
  attempt: number;
  conflicts: string[];
  commit: { sha: string; message: string; diff: string };
  /** One line per base commit that touches a conflicting file. */
  baseCommits: string[];
  notes: string[];
}

/** The brief for an implement run that resolves one stop of a rebase. */
export function resolveBrief(b: ResolveBriefInput): string {
  const diff = b.commit.diff.length > DIFF_LIMIT ? `${b.commit.diff.slice(0, DIFF_LIMIT)}\n… (diff truncated)` : b.commit.diff;
  return renderBrief({
    station: "implement",
    jobId: b.jobId,
    attempt: b.attempt,
    role: [
      "You resolve a rebase conflict. You may change only the conflicting files.",
      `Conflicting files: ${b.conflicts.join(", ")}.`,
      `Git replays the job commit ${b.commit.sha.slice(0, 12)} onto the base branch.`,
      "Keep both changes where they do not contradict each other. Report resolved false when they contradict each other.",
      KNOWLEDGE_HINT,
    ],
    skill: loadSkill("resolve"),
    inputs: [{ file: ".codeplant/in/spec.md", description: "the approved spec" }],
    outputs: [{ file: ".codeplant/out/resolve.json", description: '{"contract":"codeplant/0.1","resolved":true|false,"notes":"…"}' }],
    doneWhen: ["No conflicting file has a conflict marker, and resolve.json says whether you resolved the conflict."],
    notes: b.notes,
    untrusted: [
      { source: "job commit (message and diff)", author: "codeplant", content: `${b.commit.message}\n\n${diff}` },
      {
        source: "base commits that touch the conflicting files",
        author: "base branch",
        content: b.baseCommits.length ? b.baseCommits.join("\n") : "(none found)",
      },
    ],
  });
}

type RebaseOutcome = { ok: true; job: Job } | { ok: false; handled: boolean };

/**
 * Rebase the job branch onto the latest base. At each stop, the implement agent resolves the
 * conflict. The whole rebase counts as one repair attempt. Any failure aborts and escalates.
 */
async function rebaseWithResolution(ctx: Ctx, job: Job, dir: string): Promise<RebaseOutcome> {
  const project = ctx.project(job);
  const recipe = loadRecipe(dir);
  const oldBase = job.base_sha;
  let step = await startRebase(dir, project);
  let counted = false;
  let stops = 0;
  while (!step.done) {
    const conflicts = await unmergedFiles(dir);
    const fail = async (details: string[]): Promise<RebaseOutcome> => {
      await abortRebase(dir);
      const listed = conflicts.length ? [`Conflicting files: ${conflicts.join(", ")}`] : [];
      return { ok: false, handled: await ctx.escalate(await ctx.reload(job), REBASE_REASON, [...listed, ...details], "implementing") };
    };
    if (!conflicts.length) return fail([step.output]);
    if (!recipe.ok) return fail(["The repo's codeplant recipe is MISCONFIGURED.", ...recipe.errors]);
    const guarded = guardedConflicts(conflicts, recipe.recipe, ctx.storedPlan(job));
    if (guarded.length) {
      return fail([`An agent may not resolve conflicts under .codeplant/, in CI config or in protected paths the plan does not list: ${guarded.join(", ")}`]);
    }
    if (!counted) {
      const limit = project.limits.repair_retries;
      if (job.repair_attempts >= limit) return fail([`The repair budget is used up (${job.repair_attempts} of ${limit} attempts).`]);
      job = await ctx.store.updateJob(job.id, { repair_attempts: job.repair_attempts + 1 });
      counted = true;
    }
    stops++;
    await ctx.event(job, "rebase_conflict", { files: conflicts, stop: stops });
    const errors = await resolveStop(ctx, job, dir, conflicts, oldBase, stops);
    if (errors.length) return fail(errors);
    step = await continueRebase(dir);
  }
  // Verify diffs against the base the branch now sits on.
  const base = await git(dir, "rev-parse", `${project.remote}/${project.base_branch}`);
  if (base !== job.base_sha) job = await ctx.store.updateJob(job.id, { base_sha: base });
  return { ok: true, job };
}

/** Run the agent on one rebase stop and check its work. Returns the reasons it failed, or []. */
async function resolveStop(ctx: Ctx, job: Job, dir: string, conflicts: string[], oldBase: string | null, stop: number): Promise<string[]> {
  const project = ctx.project(job);
  const { inDir, outDir } = resetIO(dir);
  copyFileSync(join(ctx.specDir(job), "spec.md"), join(inDir, "spec.md"));
  const newBase = `${project.remote}/${project.base_branch}`;
  const range = oldBase ? `${oldBase}..${newBase}` : newBase;
  const brief = resolveBrief({
    jobId: job.id,
    attempt: stop,
    conflicts,
    commit: {
      sha: await git(dir, "rev-parse", "REBASE_HEAD"),
      message: await git(dir, "log", "-1", "--format=%B", "REBASE_HEAD"),
      diff: await git(dir, "show", "--format=", "REBASE_HEAD"),
    },
    baseCommits: (await git(dir, "log", "--format=%h %s", range, "--", ...conflicts)).split("\n").filter(Boolean),
    notes: ctx.notes(job),
  });
  const before = await statusByPath(dir);
  try {
    await ctx.runAgent(job, "implement", dir, brief, { readOnly: false });
  } catch (e) {
    await abortRebase(dir);
    throw e;
  }
  const out = validateFile(join(outDir, "resolve.json"), ResolveSchema, "json");
  if (!out.ok) return ["resolve.json is missing or invalid, so codeplant does not trust the resolution:", ...out.errors];
  if (!out.value.resolved) return [`The agent could not resolve the conflict: ${out.value.notes || "(no notes)"}`];
  const conflicting = new Set(conflicts);
  const after = await statusByPath(dir);
  const outside = [...new Set([...before.keys(), ...after.keys()])].filter((p) => !conflicting.has(p) && before.get(p) !== after.get(p));
  if (outside.length) return [`The agent changed files outside the conflict list: ${outside.join(", ")}`];
  const marked = filesWithConflictMarkers(dir, conflicts);
  if (marked.length) return [`Conflict markers remain in: ${marked.join(", ")}`];
  await stageFiles(dir, conflicts);
  const left = await unmergedFiles(dir);
  if (left.length) return [`Git still reports unmerged paths: ${left.join(", ")}`];
  return [];
}

const UNPLANNED = /^modified protected path (.+) outside the approved plan$/;

/** The protected files Implement changed outside the plan, when that is its only violation; else null. */
function unplannedProtected(violations: string[]): string[] | null {
  const files = violations.map((v) => UNPLANNED.exec(v)?.[1]);
  return files.every((f): f is string => !!f) ? files : null;
}

/**
 * Implement needed protected files the approved plan does not list. Instead of escalating, the job
 * goes back to Plan once with that as guidance. A plan that touches protected paths always waits
 * for a human's /approve-plan, so no protected file changes without a person agreeing to it.
 */
async function replanForFiles(ctx: Ctx, job: Job, files: string[]): Promise<boolean> {
  const note = `Implement needed to change protected files that the approved plan does not list: ${files.join(", ")}. Its changes were discarded. Write a new plan that lists these files in the steps that need them, or a plan that does not need them, and say why in the approach.`;
  await ctx.event(job, "auto_replan", { files });
  await ctx.transition(job, "planning", { auto_replanned: true, station_attempt: 0, last_failure_signature: null, note });
  return true;
}

type ImplementOutcome = { kind: "ok"; report: ImplementReport } | { kind: "rejected"; handled: boolean };

async function implementOnce(ctx: Ctx, job: Job, dir: string, label = ""): Promise<ImplementOutcome> {
  const plan = ctx.storedPlan(job);
  const recipe = loadRecipe(dir);
  if (!recipe.ok) return { kind: "rejected", handled: await ctx.escalate(job, "The repo's codeplant recipe is MISCONFIGURED.", recipe.errors, "implementing") };
  const { inDir, outDir } = resetIO(dir);
  const jobDir = ctx.jobDir(job);
  copyFileSync(join(ctx.specDir(job), "spec.md"), join(inDir, "spec.md"));
  copyFileSync(join(jobDir, "plan.md"), join(inDir, "plan.md"));
  const inputs = [
    { file: ".codeplant/in/spec.md", description: "the approved spec" },
    { file: ".codeplant/in/plan.md", description: "the approved plan; implement it step by step" },
  ];
  const lastVerify = ctx.readJson<VerifyReport>(join(jobDir, "verify-report.json"));
  if (lastVerify && lastVerify.result !== "pass") {
    copyFileSync(join(jobDir, "verify-report.json"), join(inDir, "verify-report.json"));
    inputs.push({ file: ".codeplant/in/verify-report.json", description: "why the previous attempt failed Verify; fix this first" });
  }
  if (existsSync(join(jobDir, "review-blocking.json"))) {
    copyFileSync(join(jobDir, "review-blocking.json"), join(inDir, "review-findings.json"));
    inputs.push({ file: ".codeplant/in/review-findings.json", description: "blocking review findings; resolve every one" });
  }
  const spec = ctx.approvedSpec(job);
  const flags = flagBrief(job, recipe.recipe, inDir);
  inputs.push(...flags.inputs);
  const runs = job.implement_runs + 1;
  const brief = renderBrief({
    station: "implement",
    jobId: job.id,
    attempt: runs,
    role: [
      "You may change repository files to implement the plan.",
      "Never change anything under .codeplant/ (write knowledge proposals to .codeplant/out/knowledge/ instead), CI configuration, or protected paths outside the plan.",
      "Never delete, skip or weaken existing tests.",
      `Your acceptance criteria: ${ctx.acIds(job, spec).join(", ")}.`,
      ...flags.role,
      KNOWLEDGE_HINT,
    ],
    skill: loadSkill("implement"),
    inputs,
    outputs: [
      { file: ".codeplant/out/implement.json", description: '{"contract":"codeplant/0.1","steps_done":["S1",…],"tests":[{"ac":"AC-1","file":"…","name":"AC-1 …"}],"notes":"…"}' },
      { file: ".codeplant/out/knowledge/<name>.md", description: "optional: proposed additions to .codeplant/knowledge/ (a new convention, glossary term or ADR you discovered). Humans review them separately." },
    ],
    doneWhen: ["All plan steps are implemented, every automated criterion has a tagged test, and the full test suite passes."],
    notes: ctx.notes(job),
  });
  await ctx.runAgent(job, "implement", dir, brief, { readOnly: false });
  await ctx.store.updateJob(job.id, { implement_runs: runs });
  const fresh = await ctx.reload(job);

  const report = validateFile(join(outDir, "implement.json"), ImplementReportSchema, "json");
  if (!report.ok) return { kind: "rejected", handled: await ctx.rejectOutput(fresh, "implement", report.errors) };
  const baseSha = fresh.base_sha!;
  const changes = await changedFiles(dir, baseSha);
  if (!changes.length) return { kind: "rejected", handled: await ctx.rejectOutput(fresh, "implement", ["no repository changes were made"]) };
  // Knowledge proposals codeplant committed after an earlier run are not this run's doing.
  const proposed = new Set(
    (await git(dir, "log", "--format=", "--name-only", "--grep=^codeplant(knowledge):", `${baseSha}..HEAD`)).split("\n").filter(Boolean),
  );
  const pending = new Set(await uncommittedFiles(dir));
  const own = changes.filter((c) => !(proposed.has(c.path) && !pending.has(c.path)));
  const violations = checkGuardrails(own, plan, recipe.recipe, { allowDeletedTests: !!fresh.flag_removal });
  if (violations.length) {
    await discardUncommitted(dir);
    const unplanned = unplannedProtected(violations);
    if (unplanned && !fresh.auto_replanned) return { kind: "rejected", handled: await replanForFiles(ctx, fresh, unplanned) };
    return { kind: "rejected", handled: await ctx.escalate(fresh, "Implement broke codeplant's guardrails; its uncommitted changes were discarded.", violations, "implementing") };
  }
  writeFileSync(join(jobDir, `implement${label}.json`), report.raw);
  await commitAll(dir, `codeplant(implement): #${job.ticket_number} run ${runs}`);

  // Knowledge proposals go in their own commit so reviewers can judge them separately.
  const kDir = join(outDir, "knowledge");
  if (existsSync(kDir)) {
    const files = readdirSync(kDir).filter((f) => f.endsWith(".md"));
    for (const f of files) {
      mkdirSync(join(dir, ".codeplant", "knowledge"), { recursive: true });
      copyFileSync(join(kDir, f), join(dir, ".codeplant", "knowledge", f));
    }
    if (files.length && (await commitAll(dir, `codeplant(knowledge): proposals from #${job.ticket_number}`))) {
      await ctx.event(fresh, "knowledge_proposed", { files });
    }
  }
  return { kind: "ok", report: report.value };
}

/** Best-of-N (opt-in): N candidates in separate worktrees; the smallest passing one wins. */
async function bestOf(ctx: Ctx, job: Job, n: number): Promise<boolean> {
  const ws = await ctx.workspace(job);
  const start = await headSha(ws.path);
  const candidates: { sha: string; churn: number; pass: boolean; label: string }[] = [];
  for (let i = 1; i <= n; i++) {
    const dir = ctx.scratch(job, `candidate-${i}`);
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: ws.path });
    mkdirSync(dirname(dir), { recursive: true });
    await git(ws.path, "worktree", "add", "--detach", "--force", dir, start);
    try {
      const current = await ctx.reload(job);
      const result = await implementOnce(ctx, current, dir, `-candidate-${i}`);
      if (result.kind === "rejected") {
        if ((await ctx.reload(job)).state === "escalated") return true;
        continue;
      }
      const sha = await headSha(dir);
      const report = await verifyAt(ctx, await ctx.reload(job), sha, result.report);
      const stat = await git(dir, "diff", "--shortstat", start, sha);
      const churn = [...stat.matchAll(/(\d+) (insertion|deletion)/g)].reduce((s, m) => s + Number(m[1]), 0);
      candidates.push({ sha, churn, pass: report.result === "pass", label: `-candidate-${i}` });
    } finally {
      await exec("git", ["worktree", "remove", "--force", dir], { cwd: ws.path });
    }
  }
  if (!candidates.length) return ctx.rejectOutput(await ctx.reload(job), "implement", [`none of ${n} candidates produced valid output`]);
  const best = [...candidates].sort((a, b) => Number(b.pass) - Number(a.pass) || a.churn - b.churn)[0]!;
  await git(ws.path, "reset", "--hard", "--quiet", best.sha);
  copyFileSync(join(ctx.jobDir(job), `implement${best.label}.json`), join(ctx.jobDir(job), "implement.json"));
  await ctx.event(job, "best_of", { candidates: candidates.map((c) => ({ pass: c.pass, churn: c.churn })), chosen: best.label });
  await ctx.transition(await ctx.reload(job), "verifying", { station_attempt: 0, note: null });
  return true;
}

// ── Verify ─────────────────────────────────────────────────────────────────

async function verifyAt(ctx: Ctx, job: Job, sha: string, implementReport?: ImplementReport): Promise<VerifyReport> {
  const ws = await ctx.workspace(job);
  const jobDir = ctx.jobDir(job);
  const spec = ctx.approvedSpec(job);
  const holdoutReport = ctx.readJson<unknown>(join(jobDir, "holdout.json"));
  const repro = ctx.readJson<Repro>(join(jobDir, "repro.json"));
  const implementData = implementReport ?? ImplementReportSchema.parse(ctx.readJson(join(jobDir, "implement.json")));
  const input: FullVerifyInput = {
    repo: ws.path,
    baseSha: ws.baseSha,
    headSha: sha,
    spec,
    plan: ctx.storedPlan(job),
    implement: implementData,
    acIds: ctx.acIds(job, spec),
    holdout: holdoutReport ? { report: HoldoutSchema.parse(holdoutReport) as Holdout, dir: join(jobDir, "holdout") } : undefined,
    reproTest: repro?.mode === "automated" && repro.test ? { ac: repro.ac, file: repro.test.file, name: repro.test.name } : undefined,
    darkFlag: job.feature_flag && !job.flag_removal ? job.feature_flag : undefined,
    regressionOnly: !!job.flag_removal,
    flagRemoval: !!job.flag_removal,
    scratch: ctx.scratch(job, "verify"),
    run: await ctx.shellRun(job),
  };
  if (isOn("factory_activity")) return ctx.trackVerify(job, (onCheck) => runFullVerify({ ...input, onCheck }));
  return runFullVerify(input);
}

/** Shared repair-loop decision for Verify and Review failures. */
async function repairOrEscalate(ctx: Ctx, job: Job, sig: string | undefined, details: string[], note: string): Promise<boolean> {
  const project = ctx.project(job);
  if (sig && sig === job.last_failure_signature) return ctx.escalate(job, "No progress: the same failure happened twice in a row.", details, "implementing");
  if (job.repair_attempts >= project.limits.repair_retries) {
    return ctx.escalate(job, `Still failing after ${job.repair_attempts} repair attempt(s).`, details, "implementing");
  }
  await ctx.transition(job, "implementing", { repair_attempts: job.repair_attempts + 1, last_failure_signature: sig ?? null, note });
  return true;
}

export async function verify(ctx: Ctx, job: Job): Promise<boolean> {
  const jobDir = ctx.jobDir(job);
  // A holdout rewrite that has not finished yet: Verify never runs without the holdout tests.
  if (job.holdout_rewritten && ctx.project(job).holdout.enabled && !existsSync(join(jobDir, "holdout.json"))) return writeHoldout(ctx, job);
  const ws = await ctx.workspace(job);
  const sha = await headSha(ws.path);
  const report = await verifyAt(ctx, job, sha);
  writeFileSync(join(ctx.jobDir(job), "verify-report.json"), JSON.stringify(report, null, 2));
  await ctx.event(job, "verify", { result: report.result, head: sha, checks: report.checks.map((c) => ({ id: c.id, result: c.result })) });
  const details = report.checks.filter((c) => c.result === "fail" || c.result === "misconfigured").map((c) => `${c.id}: ${c.summary}`);
  if (report.result === "pass") {
    rmSync(join(ctx.jobDir(job), "review-blocking.json"), { force: true });
    await ctx.transition(job, "reviewing");
    return true;
  }
  if (report.result === "misconfigured") {
    return ctx.escalate(job, "Verify is MISCONFIGURED: the recipe does not declare everything the gates need, so it fails closed.", details, "verifying");
  }
  const failed = report.checks.filter((c) => c.result === "fail");
  const holdoutOnly = failed.length > 0 && failed.every((c) => c.id.startsWith("holdout."));
  if (report.signature && report.signature === job.last_failure_signature && holdoutOnly && !job.holdout_rewritten && existsSync(join(jobDir, "holdout.json"))) {
    return rewriteHoldout(ctx, job, failed);
  }
  return repairOrEscalate(ctx, job, report.signature, details, `Verify failed (${details.join("; ")}). See .codeplant/in/verify-report.json.`);
}

/**
 * Only holdout tests failed, the same way twice. The tests may be wrong rather than the code (in
 * the pilot, a holdout helper waited for a run that could not end), so the holdout agent rewrites
 * them once from the spec, with the earlier tests and their failures as input. It still never sees
 * the implementation. A second time, the job escalates as usual.
 */
async function rewriteHoldout(ctx: Ctx, job: Job, failed: { id: string; summary: string; log_excerpt?: string }[]): Promise<boolean> {
  const jobDir = ctx.jobDir(job);
  const previous = join(jobDir, "holdout.prev");
  rmSync(previous, { recursive: true, force: true });
  renameSync(join(jobDir, "holdout"), previous);
  renameSync(join(jobDir, "holdout.json"), join(previous, "holdout.json"));
  const failures = failed.map((c) => `## ${c.id}\n\n${c.summary}\n\n\`\`\`\n${(c.log_excerpt ?? "").slice(-4000)}\n\`\`\`\n`).join("\n");
  writeFileSync(join(jobDir, "holdout-failures.md"), failures);
  await ctx.event(job, "holdout_rewrite", { checks: failed.map((c) => c.id) });
  const fresh = await ctx.store.updateJob(job.id, { holdout_rewritten: true, last_failure_signature: null, station_attempt: 0 });
  return writeHoldout(ctx, fresh);
}

// ── Review ─────────────────────────────────────────────────────────────────

export async function review(ctx: Ctx, job: Job): Promise<boolean> {
  const project = ctx.project(job);
  const ws = await ctx.workspace(job);
  const sha = await headSha(ws.path);
  const jobDir = ctx.jobDir(job);
  const diff = (await exec("git", ["diff", "--no-color", ws.baseSha, sha], { cwd: ws.path, maxOutput: 4_000_000 })).stdout;

  const runLens = async (lens: "spec" | "standards" | "security"): Promise<{ lens: string; findings: ReviewFinding[]; errors?: string[] }> => {
    const dir = ctx.scratch(job, `review-${lens}`);
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: ws.path });
    rmSync(dir, { recursive: true, force: true });
    mkdirSync(dirname(dir), { recursive: true });
    await git(ws.path, "worktree", "add", "--detach", "--force", dir, sha);
    try {
      const { inDir, outDir } = resetIO(dir);
      copyFileSync(join(ctx.specDir(job), "spec.md"), join(inDir, "spec.md"));
      copyFileSync(join(jobDir, "plan.md"), join(inDir, "plan.md"));
      copyFileSync(join(jobDir, "verify-report.json"), join(inDir, "verify-report.json"));
      writeFileSync(join(inDir, "diff.patch"), diff);
      const brief = renderBrief({
        station: "review",
        jobId: job.id,
        attempt: job.repair_attempts + 1,
        role: [...READ_ONLY_ROLE, `Your lens: **${lens}**.`, "You have not seen how this change was written. Judge only the artifacts.", KNOWLEDGE_HINT],
        skill: loadSkill("review"),
        inputs: [
          { file: ".codeplant/in/spec.md", description: "the approved spec" },
          { file: ".codeplant/in/plan.md", description: "the approved plan" },
          { file: ".codeplant/in/diff.patch", description: "the full change against the base" },
          { file: ".codeplant/in/verify-report.json", description: "the deterministic Verify results (all passed)" },
        ],
        outputs: [{ file: ".codeplant/out/review-findings.json", description: `{"contract":"codeplant/0.1","lens":"${lens}","findings":[{"id":"F1","severity":"blocking|should-fix|nit","file":"…","line":0,"ref":"AC-n or CONV-n","summary":"…","suggestion":"…"}]}` }],
        doneWhen: ["review-findings.json lists every real problem for your lens; an empty list is fine when there are none."],
      });
      const run = await ctx.runAgent(job, "review", dir, brief, { readOnly: true });
      if (run.violation) return { lens, findings: [], errors: run.violation };
      const v = validateFile(join(outDir, "review-findings.json"), ReviewFindingsSchema, "json");
      if (!v.ok) return { lens, findings: [], errors: v.errors };
      if (v.value.lens !== lens) return { lens, findings: [], errors: [`lens must be "${lens}"`] };
      return { lens, findings: v.value.findings };
    } finally {
      await exec("git", ["worktree", "remove", "--force", dir], { cwd: ws.path });
    }
  };

  const results = await Promise.all(project.review.lenses.map((l) => runLens(l)));
  const errors = results.flatMap((r) => (r.errors ?? []).map((e) => `${r.lens}: ${e}`));
  if (errors.length) return ctx.rejectOutput(job, "review", errors);

  // Merge and de-duplicate findings across lenses.
  const seen = new Set<string>();
  const findings: (ReviewFinding & { lens: string })[] = [];
  for (const r of results) {
    for (const f of r.findings) {
      const key = `${f.file}:${f.line}:${f.summary.toLowerCase().replace(/\W+/g, " ").trim()}`;
      if (seen.has(key)) continue;
      seen.add(key);
      findings.push({ ...f, lens: r.lens });
    }
  }
  const blocking = findings.filter((f) => f.severity === "blocking");
  for (const r of results) {
    await ctx.event(job, "review", { lens: r.lens, blocking: r.findings.filter((f) => f.severity === "blocking").length, other: r.findings.filter((f) => f.severity !== "blocking").length });
  }
  writeFileSync(join(jobDir, "review.json"), JSON.stringify(findings.filter((f) => f.severity !== "blocking"), null, 2));
  if (blocking.length) {
    writeFileSync(join(jobDir, "review-blocking.json"), JSON.stringify({ contract: "codeplant/0.1", findings: blocking }, null, 2));
    const sig = signature("review", blocking.map((f) => `${f.file}:${f.summary}`).sort().join("\n"));
    return repairOrEscalate(ctx, job, sig, blocking.map((f) => `[${f.lens}] ${f.summary}`), `Review found ${blocking.length} blocking issue(s). See .codeplant/in/review-findings.json.`);
  }
  await ctx.transition(job, "shipping", { station_attempt: 0 });
  return true;
}

// ── Ship ───────────────────────────────────────────────────────────────────

export async function ship(ctx: Ctx, job: Job): Promise<boolean> {
  const project = ctx.project(job);
  const forge = ctx.forge(job);
  const ws = await ctx.workspace(job);
  const jobDir = ctx.jobDir(job);
  const spec = ctx.approvedSpec(job);
  const sha = await headSha(ws.path);
  const verifyReport = ctx.readJson<VerifyReport>(join(jobDir, "verify-report.json"))!;
  const ticket = await forge.getTicket(job.ticket_number);
  const knowledge = (await git(ws.path, "diff", "--name-only", ws.baseSha, sha)).split("\n").filter((f) => f.startsWith(".codeplant/knowledge/"));

  await git(ws.path, "push", "--quiet", "--force-with-lease", "-u", project.remote, `${ws.branch}:${ws.branch}`);
  const body = renderChangeRequestBody({
    ticketNumber: job.ticket_number,
    spec,
    specHash: job.approved_spec_hash!,
    acIds: ctx.acIds(job, spec),
    plan: ctx.storedPlan(job),
    implement: ImplementReportSchema.parse(ctx.readJson(join(jobDir, "implement.json"))),
    verify: verifyReport,
    findings: ctx.readJson<ReviewFinding[]>(join(jobDir, "review.json")) ?? [],
    knowledge,
    headSha: sha,
    repairAttempts: job.repair_attempts,
    costUsd: job.cost_usd,
    featureFlag: job.feature_flag ? { name: job.feature_flag, removal: !!job.flag_removal } : undefined,
  });
  let number = job.cr_number;
  let url = job.cr_url;
  if (number) {
    await forge.updateChangeRequestBody(number, body);
    await forge.postChangeRequestComment(number, renderNotice(`codeplant: updated and re-verified at \`${sha.slice(0, 12)}\`.`));
  } else {
    const suffix = job.flag_removal ? ` [remove flag ${job.feature_flag}]` : job.ac_ids ? ` [${job.ac_ids.join(", ")}]` : "";
    const cr = await forge.openChangeRequest({ head: ws.branch, base: project.base_branch, title: `${ticket.title}${suffix} (codeplant #${job.ticket_number})`, body });
    number = cr.number;
    url = cr.url;
    await forge.postComment(job.ticket_number, renderNotice(`### codeplant · change request ready for review\n\n${cr.url}`));
  }
  const flagged = verifyReport.checks.some((c) => c.result === "flag");
  if (flagged) await forge.addLabels({ kind: "change_request", number }, ["codeplant:needs-attention"]);
  await ctx.transition(job, "in_review", { cr_number: number, cr_url: url, verified_head_sha: sha, repair_attempts: 0, last_failure_signature: null, note: null });
  return true;
}

export const STATIONS: Partial<Record<Job["state"], (ctx: Ctx, job: Job) => Promise<boolean>>> = {
  grilling: grill,
  reproducing: reproduce,
  planning: plan,
  implementing: implement,
  verifying: verify,
  reviewing: review,
  shipping: ship,
};

/**
 * The agent key of the job's next station run, or null when its state runs no agent.
 * Implementing runs the holdout agent first while the holdout tests are not written yet.
 */
export function nextAgentKey(ctx: Ctx, job: Job): StationAgentKey | null {
  if (job.state === "implementing") {
    const project = ctx.project(job);
    return project.holdout.enabled && !job.flag_removal && !existsSync(join(ctx.jobDir(job), "holdout.json")) ? "holdout" : "implement";
  }
  const station = stationOf(job.state);
  return station === "grill" || station === "reproduce" || station === "plan" || station === "review" ? station : null;
}

export function stationOf(state: Job["state"]): StationName | null {
  const map: Partial<Record<Job["state"], StationName>> = { grilling: "grill", reproducing: "reproduce", planning: "plan", implementing: "implement", reviewing: "review" };
  return map[state] ?? null;
}

export { relative };
