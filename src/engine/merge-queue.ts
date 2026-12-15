import { mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Project } from "../config.js";
import { renderNotice } from "../render.js";
import type { Job } from "../store/types.js";
import { exec, git } from "../util/exec.js";
import { runCleanBasics } from "../verify.js";
import type { Ctx } from "./ctx.js";
import { maybeFinishParent } from "./human.js";

/**
 * Batching, bisecting merge queue (ADR-0016). Queued change requests are combined onto the
 * latest base in a scratch worktree and verified together; a passing batch is merged through
 * the forge (hash-bound to the verified head). A failing batch is bisected: halves are tried
 * separately until the culprit is found and ejected back to Implement.
 */
export async function mergeQueuePass(ctx: Ctx, project: Project): Promise<number> {
  if (project.merge.mode !== "queue") return 0;
  const queued = (await ctx.store.listJobs({ projectId: project.id, states: ["queued_for_merge"] })).sort((a, b) =>
    a.updated_at.localeCompare(b.updated_at),
  );
  if (!queued.length) return 0;
  const forge = ctx.deps.forge(project);

  // Drop anything that was merged, closed or pushed to since it was queued.
  const live: Job[] = [];
  const titles = new Map<string, string>();
  for (const job of queued) {
    const cr = await forge.getChangeRequest(job.cr_number!);
    titles.set(job.id, cr.title);
    if (cr.state === "merged") {
      await ctx.transition(job, "merged");
      await maybeFinishParent(ctx, job);
    } else if (cr.state === "closed") await ctx.transition(job, "abandoned", { note: "change request closed while queued" });
    else if (cr.headSha !== job.verified_head_sha) await ctx.transition(job, "in_review", { note: "head changed while queued" });
    else live.push(job);
  }
  if (!live.length) return queued.length;

  const repo = project.local_path;
  await git(repo, "fetch", "--quiet", project.remote, project.base_branch, ...live.map((j) => j.branch!));
  const baseTip = await git(repo, "rev-parse", `${project.remote}/${project.base_branch}`);
  const batch = live.slice(0, project.merge.batch_size);
  const key = `${baseTip}:${batch.map((j) => j.verified_head_sha).join(",")}`;
  if (batch.every((j) => j.merge_checked === key)) return 0; // unchanged since last failed check

  const scratch = join(ctx.config.data_dir, "scratch", `merge-${project.id}`);
  const result = await tryBatch(ctx, repo, baseTip, batch, scratch);
  if (result.ok) {
    let merged = 0;
    for (const job of batch) {
      const method = project.merge.method;
      // Forge-neutral title and body (CONV-3); the forge adapter adds its own number suffix.
      const commit = method === "squash" ? { title: titles.get(job.id)!, body: `codeplant ticket: ${forge.ticketRef(job.ticket_number)}` } : undefined;
      const r = await forge.mergeChangeRequest(job.cr_number!, { expectedHeadSha: job.verified_head_sha!, method, ...(commit ? { commit } : {}) });
      if (r.merged) {
        await ctx.event(job, "merge_queue", { action: "merged", batch: batch.map((b) => b.cr_number), sha: r.sha });
        await ctx.transition(job, "merged");
        await maybeFinishParent(ctx, job);
        merged++;
      } else {
        await ctx.event(job, "merge_failed", { message: r.message });
        await forge.postChangeRequestComment(job.cr_number!, renderNotice(`codeplant: the forge refused the merge: ${r.message ?? "unknown reason"}. Back in review.`));
        await ctx.transition(job, "in_review", { note: `merge refused: ${r.message ?? ""}` });
        break; // later ones were verified on top of this one
      }
    }
    return merged || 1;
  }

  // Bisect to find the culprit(s).
  const culprits = result.conflict ? [result.conflict] : batch.length === 1 ? [...batch] : await bisectBatch(ctx, repo, baseTip, batch, scratch);
  if (!culprits.length) {
    // Each passes alone but not together: eject the newest.
    culprits.push(batch[batch.length - 1]!);
  }
  for (const job of culprits) {
    await ctx.event(job, "merge_queue", { action: "ejected", batch: batch.map((b) => b.cr_number), culprit: job.cr_number, reason: result.reason });
    await forge.postChangeRequestComment(
      job.cr_number!,
      renderNotice(`codeplant: ejected from the merge queue: it fails on top of the latest base (${result.reason}). Rebasing and repairing.`),
    );
    await ctx.transition(job, "implementing", {
      note: `The change fails when combined with the latest ${project.base_branch}: ${result.reason}. Rebase onto it and fix.`,
      repair_attempts: 0,
      last_failure_signature: null,
      station_attempt: 0,
      verified_head_sha: null,
    });
  }
  for (const job of batch) if (!culprits.includes(job)) await ctx.store.updateJob(job.id, { merge_checked: null });
  // The rest of the queue no longer waits on the culprits: try it again now, so ejected work
  // rebuilds on the newest base. Each round removes at least one job, so this terminates.
  return culprits.length + (await mergeQueuePass(ctx, project));
}

async function tryBatch(ctx: Ctx, repo: string, baseTip: string, jobs: Job[], scratch: string): Promise<{ ok: true } | { ok: false; reason: string; conflict?: Job }> {
  const dir = join(scratch, "combine");
  await exec("git", ["worktree", "remove", "--force", dir], { cwd: repo });
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  await git(repo, "worktree", "add", "--detach", "--force", dir, baseTip);
  try {
    for (const job of jobs) {
      const r = await exec("git", ["-c", "user.name=codeplant", "-c", "user.email=codeplant@users.noreply.github.com", "merge", "--no-ff", "--no-edit", job.verified_head_sha!], { cwd: dir });
      if (r.code !== 0) {
        await exec("git", ["merge", "--abort"], { cwd: dir });
        return { ok: false, reason: `merge conflict with ${job.branch}`, conflict: job };
      }
    }
    const sha = await git(dir, "rev-parse", "HEAD");
    const key = `${baseTip}:${jobs.map((j) => j.verified_head_sha).join(",")}`;
    const report = await runCleanBasics(repo, sha, join(scratch, "verify"), await ctx.shellRun(jobs[0]!));
    for (const job of jobs) {
      await ctx.store.updateJob(job.id, { merge_checked: key });
      await ctx.event(job, "merge_queue", { action: "batch_verify", batch: jobs.map((b) => b.cr_number), result: report.result });
    }
    if (report.result === "pass") return { ok: true };
    const failed = report.checks.find((c) => c.result !== "pass" && c.result !== "skipped");
    return { ok: false, reason: failed ? `${failed.id}: ${failed.summary}` : report.result };
  } finally {
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: repo });
    await ctx.release(jobs[0]!.id);
  }
}

async function bisectBatch(ctx: Ctx, repo: string, baseTip: string, jobs: Job[], scratch: string): Promise<Job[]> {
  if (jobs.length === 1) {
    const r = await tryBatch(ctx, repo, baseTip, jobs, scratch);
    return r.ok ? [] : jobs;
  }
  const mid = jobs.length >> 1;
  const left = jobs.slice(0, mid);
  const right = jobs.slice(mid);
  const l = await tryBatch(ctx, repo, baseTip, left, scratch);
  const leftBad = l.ok ? [] : await bisectBatch(ctx, repo, baseTip, left, scratch);
  const r = await tryBatch(ctx, repo, baseTip, right, scratch);
  const rightBad = r.ok ? [] : await bisectBatch(ctx, repo, baseTip, right, scratch);
  return [...leftBad, ...rightBad];
}
