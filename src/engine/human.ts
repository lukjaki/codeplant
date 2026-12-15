import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { type Command, isCodeplantComment, parseCommands } from "../commands.js";
import { mergersOf } from "../config.js";
import type { Comment } from "../forge/types.js";
import { renderNotice } from "../render.js";
import type { Job, JobPatch, JobState } from "../store/types.js";
import { resetToRemoteBranch } from "../workspace.js";
import { applyAttribute } from "./attribution.js";
import type { Ctx } from "./ctx.js";

interface Transition {
  state: JobState;
  patch?: JobPatch;
}

const FRESH = { station_attempt: 0, note: null } satisfies JobPatch;

/** Ticket comments for jobs waiting on a human: answers, approvals and escalation commands. */
export async function handleTicketComments(ctx: Ctx, job: Job): Promise<boolean> {
  const project = ctx.project(job);
  const forge = ctx.forge(job);
  const comments = await forge.listComments(job.ticket_number, job.last_comment_id);
  if (!comments.length) return false;
  let lastId = job.last_comment_id;
  let next: Transition | null = null;
  let gotReply = false;
  // Split children share the parent's ticket: only the parent (or a lone job) answers grilling;
  // children react to commands addressed to the whole ticket.
  for (const c of comments) {
    lastId = c.id;
    if (isCodeplantComment(c.body)) continue;
    const isApprover = project.approvers.includes(c.author);
    if (!isApprover && !project.trigger_allowlist.includes(c.author)) {
      await ctx.event(job, "comment_ignored", { comment: c.id, author: c.author, reason: "not allowlisted" });
      continue;
    }
    const commands = parseCommands(c.body);
    for (const cmd of commands) {
      const reject = (reason: string) => ctx.event(job, "command_ignored", { comment: c.id, author: c.author, command: cmd.name, reason });
      if (cmd.name === "codeplant") continue; // trigger, handled at intake
      if (!isApprover) {
        await reject("not an approver");
        continue;
      }
      if (cmd.name === "attribute") {
        const err = await applyAttribute(ctx, job, c.author, cmd.arg);
        if (err) await reject(err);
        continue;
      }
      if (c.id <= (job.gate_comment_id ?? 0) && cmd.name !== "abandon") {
        await reject("posted before the item it would approve");
        continue;
      }
      const t = commandTransition(job, cmd);
      if (!t) {
        await reject(`not valid while ${job.state}`);
        continue;
      }
      await ctx.event(job, "command", { comment: c.id, author: c.author, command: cmd.name, arg: cmd.arg });
      next = t;
      break;
    }
    if (next) break;
    if (!commands.length && job.state === "awaiting_reply") gotReply = true;
  }

  if (next) {
    if (next.state === "abandoned") await forge.postComment(job.ticket_number, renderNotice("codeplant: job abandoned."));
    await ctx.transition(job, next.state, { ...next.patch, last_comment_id: lastId });
    return true;
  }
  if (gotReply) {
    await ctx.transition(job, "grilling", { ...FRESH, last_comment_id: lastId });
    return true;
  }
  await ctx.store.updateJob(job.id, { last_comment_id: lastId });
  return false;
}

export function commandTransition(job: Job, cmd: Command): Transition | null {
  if (cmd.name === "abandon") return { state: "abandoned" };
  switch (job.state) {
    case "awaiting_approval":
      if (cmd.name === "approve-spec") {
        return { state: job.work_type === "bug" ? "reproducing" : "planning", patch: { ...FRESH, approved_spec_hash: job.spec_hash } };
      }
      if (cmd.name === "revise") return { state: "grilling", patch: { ...FRESH, note: `An approver asked for revisions before approving: ${cmd.arg || "(no details)"}` } };
      return null;
    case "awaiting_repro_confirmation":
      if (cmd.name === "confirm-repro") return { state: "planning", patch: FRESH };
      if (cmd.name === "revise") return { state: "reproducing", patch: { ...FRESH, note: `An approver says the reproduction is not right: ${cmd.arg || "(no details)"}` } };
      return null;
    case "awaiting_plan_approval":
      if (cmd.name === "approve-plan") return { state: "implementing", patch: FRESH };
      if (cmd.name === "replan") return { state: "planning", patch: { ...FRESH, note: `Approver guidance for a new plan: ${cmd.arg || "(none)"}` } };
      return null;
    case "escalated": {
      const reset = { ...FRESH, repair_attempts: 0, last_failure_signature: null, escalation_reason: null };
      if (cmd.name === "retry") return { state: job.resume_state ?? "implementing", patch: { ...reset, note: cmd.arg ? `Approver hint: ${cmd.arg}` : null } };
      if (cmd.name === "replan" && job.approved_spec_hash) {
        return { state: "planning", patch: { ...reset, note: cmd.arg ? `Approver guidance for a new plan: ${cmd.arg}` : null } };
      }
      // Re-spec in place: back to Grill with the current spec, which needs a fresh /approve-spec.
      // Split children share their parent's spec, so they cannot revise it on their own.
      if (cmd.name === "revise" && job.spec_hash && !job.parent_job_id) {
        return {
          state: "grilling",
          patch: {
            ...reset,
            approved_spec_hash: null,
            note: `An approver asked to revise the approved spec: ${cmd.arg || "(no details)"}. Start from .codeplant/in/current-spec.md, change only what this asks, and write the revised spec.md (no new round unless the note raises a real decision).`,
          },
        };
      }
      return null;
    }
    default:
      return null;
  }
}

/**
 * A change request waiting on humans: detect merge/close, invalidate evidence when someone
 * else pushes (hash binding), and handle `/fix` and `/merge` comments on the change request.
 */
export async function handleChangeRequest(ctx: Ctx, job: Job): Promise<boolean> {
  if (!job.cr_number) return false;
  const project = ctx.project(job);
  const forge = ctx.forge(job);
  const cr = await forge.getChangeRequest(job.cr_number);
  if (cr.state === "merged") {
    await ctx.transition(job, "merged", { note: null });
    await maybeFinishParent(ctx, job);
    return true;
  }
  if (cr.state === "closed") {
    await ctx.transition(job, "abandoned", { note: "change request closed without merging" });
    return true;
  }
  // Ticket-level /abandon still applies.
  if (await ticketAbandon(ctx, job)) return true;

  if (job.verified_head_sha && cr.headSha !== job.verified_head_sha) {
    const ws = await ctx.workspace(job);
    const head = await resetToRemoteBranch(ws.path, project, job.branch!);
    await ctx.event(job, "evidence_invalidated", { verified: job.verified_head_sha, head });
    await forge.postChangeRequestComment(
      job.cr_number,
      renderNotice(`codeplant: the head moved to \`${head.slice(0, 12)}\` after verification, so the evidence no longer applies. Re-verifying.`),
    );
    await ctx.transition(job, "verifying", { verified_head_sha: null, merge_checked: null });
    return true;
  }

  const comments = await forge.listChangeRequestComments(job.cr_number, job.last_cr_comment_id);
  if (!comments.length) return false;
  const lastId = comments[comments.length - 1]!.id;
  const feedback: Comment[] = [];
  for (const c of comments) {
    if (isCodeplantComment(c.body)) continue;
    const commands = parseCommands(c.body);
    const fix = commands.find((x) => x.name === "fix");
    const merge = commands.find((x) => x.name === "merge");
    const reviewer = project.approvers.includes(c.author) || mergersOf(project).includes(c.author);
    if (!commands.length && reviewer) feedback.push(c);
    if (fix) {
      if (!reviewer) {
        await ctx.event(job, "command_ignored", { comment: c.id, author: c.author, command: "fix", reason: "not a reviewer" });
        continue;
      }
      if (fix.arg) feedback.push({ ...c, body: fix.arg });
      const text = feedback.map((f) => `- ${f.author}: ${f.body.trim()}`).join("\n");
      writeFileSync(
        join(ctx.jobDir(job), "review-blocking.json"),
        JSON.stringify({ contract: "codeplant/0.1", findings: feedback.map((f, i) => ({ id: `H${i + 1}`, severity: "blocking", file: "", line: 0, ref: "", summary: f.body.trim(), suggestion: "" })) }, null, 2),
      );
      await ctx.event(job, "command", { comment: c.id, author: c.author, command: "fix", feedback: feedback.length });
      await forge.postChangeRequestComment(job.cr_number, renderNotice(`codeplant: working on ${feedback.length} piece(s) of feedback.`));
      await ctx.transition(job, "implementing", {
        last_cr_comment_id: lastId,
        repair_attempts: 0,
        last_failure_signature: null,
        station_attempt: 0,
        note: `Human reviewers asked for changes:\n${text}`,
      });
      return true;
    }
    if (merge) {
      if (!mergersOf(project).includes(c.author)) {
        await ctx.event(job, "command_ignored", { comment: c.id, author: c.author, command: "merge", reason: "not a merger" });
        continue;
      }
      await ctx.event(job, "command", { comment: c.id, author: c.author, command: "merge" });
      if (project.merge.mode === "label-only") {
        await forge.addLabels({ kind: "change_request", number: job.cr_number }, ["codeplant:merge-ready"]);
        await forge.postChangeRequestComment(job.cr_number, renderNotice("codeplant: labelled `codeplant:merge-ready` for your forge's merge queue."));
        await ctx.store.updateJob(job.id, { last_cr_comment_id: lastId });
        return true;
      }
      await forge.postChangeRequestComment(job.cr_number, renderNotice("codeplant: queued for merge."));
      await ctx.event(job, "merge_queue", { action: "enqueued", batch: [job.cr_number] });
      await ctx.transition(job, "queued_for_merge", { last_cr_comment_id: lastId, merge_checked: null });
      return true;
    }
  }
  await ctx.store.updateJob(job.id, { last_cr_comment_id: lastId });
  return false;
}

async function ticketAbandon(ctx: Ctx, job: Job): Promise<boolean> {
  const project = ctx.project(job);
  const comments = await ctx.forge(job).listComments(job.ticket_number, job.last_comment_id);
  if (!comments.length) return false;
  const lastId = comments[comments.length - 1]!.id;
  for (const c of comments) {
    if (isCodeplantComment(c.body) || !project.approvers.includes(c.author)) continue;
    const cmds = parseCommands(c.body);
    if (cmds.some((x) => x.name === "abandon")) {
      await ctx.transition(job, "abandoned", { last_comment_id: lastId });
      return true;
    }
    const attr = cmds.find((x) => x.name === "attribute");
    if (attr) await applyAttribute(ctx, job, c.author, attr.arg);
  }
  await ctx.store.updateJob(job.id, { last_comment_id: lastId });
  return false;
}

/** When every split child is merged, the parent's ticket gets a closing note. */
export async function maybeFinishParent(ctx: Ctx, job: Job): Promise<void> {
  if (!job.parent_job_id) return;
  const siblings = (await ctx.store.listJobs({ projectId: job.project_id })).filter((j) => j.parent_job_id === job.parent_job_id);
  if (siblings.every((s) => s.state === "merged")) {
    await ctx.forge(job).postComment(job.ticket_number, renderNotice("codeplant: all split change requests are merged."));
  }
}
