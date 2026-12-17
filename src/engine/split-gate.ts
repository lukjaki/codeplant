import { existsSync } from "node:fs";
import { isOn } from "../flags.js";
import { renderNotice, renderSplitGate } from "../render.js";
import { isCodeplantComment, parseCommands } from "../commands.js";
import { type Job, TERMINAL_STATES } from "../store/types.js";
import { headSha, startRebase } from "../workspace.js";
import type { Ctx } from "./ctx.js";
import { handleTicketComments } from "./human.js";
import { syncTicketStatus } from "./ticket-status.js";

/**
 * The parent gate of a split (`sub_issues` on): every part plans at once, the parent waits in
 * `awaiting_plan_approval`, and one `/approve-plan` on the parent approves every part together.
 */

const FRESH = { station_attempt: 0, note: null } as const;

/** The part jobs of a split parent, in group order. The flag-removal job is no part. */
async function partsOf(ctx: Ctx, parent: Job): Promise<Job[]> {
  return (await ctx.store.listJobs({ projectId: parent.project_id }))
    .filter((j) => j.parent_job_id === parent.id && !j.flag_removal)
    .sort((a, b) => a.id.localeCompare(b.id));
}

const depsMerged = (job: Job, all: Job[]) => job.depends_on.every((d) => all.find((j) => j.id === d)?.state === "merged");

/** True when `parent` waits at its gate and its parts own sub-issues. */
export async function isSplitParent(ctx: Ctx, parent: Job): Promise<boolean> {
  if (!isOn("sub_issues") || parent.state !== "awaiting_plan_approval" || parent.parent_job_id) return false;
  return (await partsOf(ctx, parent)).some((p) => p.sub_issue != null);
}

/** True for a part with a sub-issue whose parent still waits at the split gate. */
export async function inSetPhase(ctx: Ctx, job: Job): Promise<boolean> {
  if (!isOn("sub_issues") || job.sub_issue == null || !job.parent_job_id) return false;
  const parent = await ctx.store.getJob(job.parent_job_id);
  return parent?.state === "awaiting_plan_approval";
}

/** When every part has a valid plan, post the summary on the parent. It becomes the parent's gate. */
export async function maybePostSplitGate(ctx: Ctx, parent: Job): Promise<void> {
  if (parent.state !== "awaiting_plan_approval") return;
  const parts = await partsOf(ctx, parent);
  if (!parts.length || !parts.every((p) => p.state === "awaiting_plan_approval")) return;
  const summary = renderSplitGate(
    parts.map((p) => {
      const plan = ctx.storedPlan(p);
      return {
        id: p.id,
        subIssue: p.sub_issue ?? null,
        after: p.depends_on,
        size: plan.size,
        files: [...new Set(plan.steps.flatMap((s) => s.files))],
        triggers: p.plan_triggers ?? [],
      };
    }),
    parent.plan_triggers ?? [],
  );
  const gate = await ctx.forge(parent).postComment(parent.ticket_number, summary);
  await ctx.store.updateJob(parent.id, { gate_comment_id: gate });
  await ctx.event(parent, "split_gate", { parts: parts.map((p) => p.id), gate });
}

/**
 * `/approve-plan` on the parent. Pending sub-issue comments go first, so a `/replan` in the same
 * tick wins. Returns why the set cannot be approved, or null when it was approved.
 */
export async function approveSplit(ctx: Ctx, parent: Job): Promise<string | null> {
  for (const p of await partsOf(ctx, parent)) {
    if (p.state === "awaiting_plan_approval") await handleTicketComments(ctx, p);
  }
  const parts = await partsOf(ctx, parent);
  const waiting = parts.filter((p) => p.state !== "awaiting_plan_approval").map((p) => p.id);
  if (waiting.length) return `not every part has a valid plan: ${waiting.join(", ")}`;
  const all = await ctx.store.listJobs({ projectId: parent.project_id });
  for (const p of parts) {
    if (depsMerged(p, all)) await ctx.transition(p, "implementing", { ...FRESH, plan_approved: true });
    else {
      const approved = await ctx.store.updateJob(p.id, { plan_approved: true });
      await syncTicketStatus(ctx, approved, approved.state);
    }
  }
  await ctx.transition(parent, "done", { note: null });
  return null;
}

/** After `job` merged: start each approved sibling whose dependencies have all merged. */
export async function releaseDependents(ctx: Ctx, job: Job): Promise<void> {
  if (!isOn("sub_issues") || !job.parent_job_id) return;
  const all = await ctx.store.listJobs({ projectId: job.project_id });
  for (const s of all) {
    if (s.parent_job_id !== job.parent_job_id || s.state !== "awaiting_plan_approval" || !s.plan_approved) continue;
    if (s.depends_on.includes(job.id) && depsMerged(s, all)) await ctx.transition(s, "implementing", { ...FRESH, ...(await onLatestBase(ctx, s)) });
  }
}

/**
 * A part planned before its dependencies merged, so its worktree has no commits yet but an old
 * base. Move it onto the latest base, so it implements on top of the merged code.
 */
async function onLatestBase(ctx: Ctx, job: Job): Promise<{ base_sha?: string }> {
  if (!job.worktree || !existsSync(job.worktree)) return {};
  const step = await startRebase(job.worktree, ctx.project(job));
  return step.done ? { base_sha: await headSha(job.worktree) } : {};
}

/** A part in up-front planning cannot go on: tell the parent which part and where. */
export async function noticeBlockedPart(ctx: Ctx, job: Job, reason: string): Promise<void> {
  if (!job.parent_job_id) return;
  const parent = await ctx.store.getJob(job.parent_job_id);
  if (!parent) return;
  await ctx
    .forge(parent)
    .postComment(
      parent.ticket_number,
      renderNotice(`codeplant: the part \`${job.id}\` (#${job.sub_issue}) needs a human before the set can be approved: ${reason} See its sub-issue.`),
    );
}

/**
 * A part with a sub-issue became `abandoned`: close its sub-issue as not planned, and tell the
 * parent which part stopped. No notice when the whole split was abandoned on the parent.
 */
export async function partAbandoned(ctx: Ctx, job: Job): Promise<void> {
  if (!isOn("sub_issues") || job.sub_issue == null || !job.parent_job_id) return;
  await ctx.forge(job).closeTicketNotPlanned(job.sub_issue);
  const parent = await ctx.store.getJob(job.parent_job_id);
  if (!parent || parent.state === "abandoned") return;
  await ctx
    .forge(parent)
    .postComment(parent.ticket_number, renderNotice(`codeplant: the part \`${job.id}\` (#${job.sub_issue}) is abandoned and its sub-issue is closed. The other parts go on.`));
}

/**
 * Watch split parents whose parts own sub-issues (`sub_issues` on). An approver `/abandon` on a
 * parent after set approval abandons the parent; every open part of an abandoned parent is then
 * abandoned too. Running parts wait for a later tick. Returns the number of changes.
 */
export async function watchSplitParents(ctx: Ctx, running: { has(id: string): boolean }): Promise<number> {
  if (!isOn("sub_issues")) return 0;
  const open = (await ctx.store.listJobs({ activeOnly: true })).filter((j) => j.parent_job_id && j.sub_issue != null && !j.flag_removal);
  let progress = 0;
  for (const parentId of new Set(open.map((j) => j.parent_job_id!))) {
    let parent = await ctx.store.getJob(parentId);
    if (!parent) continue;
    if (parent.state === "done" && (await parentAbandon(ctx, parent))) {
      parent = await ctx.reload(parent);
      progress++;
    }
    if (parent.state !== "abandoned") continue;
    for (const p of open) {
      if (p.parent_job_id !== parent.id || TERMINAL_STATES.includes(p.state) || running.has(p.id)) continue;
      await ctx.transition(p, "abandoned", { note: `the parent \`${parent.id}\` was abandoned` });
      progress++;
    }
  }
  return progress;
}

/** Read the parent ticket for an approver `/abandon`. True when the parent became `abandoned`. */
async function parentAbandon(ctx: Ctx, parent: Job): Promise<boolean> {
  const project = ctx.project(parent);
  const forge = ctx.forge(parent);
  const comments = await forge.listComments(parent.ticket_number, parent.last_comment_id);
  if (!comments.length) return false;
  for (const c of comments) {
    if (isCodeplantComment(c.body) || !project.approvers.includes(c.author)) continue;
    if (parseCommands(c.body).some((x) => x.name === "abandon")) {
      await ctx.event(parent, "command", { comment: c.id, author: c.author, command: "abandon" });
      await forge.postComment(parent.ticket_number, renderNotice("codeplant: job abandoned. Every open part is abandoned too."));
      await ctx.transition(parent, "abandoned", { last_comment_id: c.id });
      return true;
    }
  }
  await ctx.store.updateJob(parent.id, { last_comment_id: comments[comments.length - 1]!.id });
  return false;
}
