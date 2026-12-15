import { existsSync, rmSync } from "node:fs";
import { join } from "node:path";
import type { Job } from "../store/types.js";
import { exec, git } from "../util/exec.js";
import { uncommittedFiles } from "../workspace.js";
import type { Ctx } from "./ctx.js";

/** One thing the cleanup removed (the sweep reuses this list for its output). */
export type Removal = { job_id: string; kind: "worktree" | "scratch"; path: string } | { job_id: string; kind: "branch"; branch: string };

/**
 * Remove a terminal job's worktree, scratch directory and (when no work can be lost) its local
 * branch, then set cleaned_at (flag `job_cleanup`, ticket #25). The job history in jobs/<id> stays.
 *
 * - merged: the branch is deleted, also after a squash merge.
 * - declined, done: the branch is deleted only when it has no commits ahead of base_sha.
 * - abandoned: the branch always stays. Uncommitted changes keep the whole worktree, and the
 *   job gets one cleanup_skipped event; a later call tries again.
 *
 * The caller makes sure that no station runs for the job.
 *
 * With `dryRun` it returns the same removals and changes nothing: no git writes, no deletes,
 * no events and no cleaned_at (`codeplant clean --dry-run`).
 */
export async function cleanupJob(ctx: Ctx, job: Job, opts: { dryRun?: boolean } = {}): Promise<Removal[]> {
  if (opts.dryRun) return plannedRemovals(ctx, job);
  const repo = ctx.project(job).local_path;
  const worktree = join(ctx.config.data_dir, "worktrees", job.id);
  const scratch = join(ctx.config.data_dir, "scratch", job.id);
  const removals: Removal[] = [];

  if (job.state === "abandoned" && existsSync(worktree)) {
    const files = await uncommittedFiles(worktree);
    if (files.length) {
      const skipped = (await ctx.store.listEvents(job.id)).some((e) => e.type === "cleanup_skipped");
      if (!skipped) {
        await ctx.event(job, "cleanup_skipped", { reason: "the worktree has uncommitted changes", files });
        ctx.log(`[${job.id}] cleanup skipped: uncommitted changes in ${worktree}`);
      }
      return removals;
    }
  }

  if (existsSync(worktree)) {
    await git(repo, "worktree", "remove", "--force", worktree);
    removals.push({ job_id: job.id, kind: "worktree", path: worktree });
    await ctx.event(job, "worktree_removed", { path: worktree });
  }
  if (existsSync(scratch)) {
    rmSync(scratch, { recursive: true, force: true });
    removals.push({ job_id: job.id, kind: "scratch", path: scratch });
    await ctx.event(job, "scratch_removed", { path: scratch });
  }
  // Scratch directories hold worktrees of the clone; a plain delete leaves their registrations.
  await git(repo, "worktree", "prune");

  if (job.branch && (await branchExists(repo, job.branch)) && (await mayDeleteBranch(repo, job))) {
    await git(repo, "branch", "-D", job.branch);
    removals.push({ job_id: job.id, kind: "branch", branch: job.branch });
    await ctx.event(job, "branch_deleted", { branch: job.branch });
  }

  await ctx.store.updateJob(job.id, { cleaned_at: new Date().toISOString() });
  for (const r of removals) ctx.log(`[${job.id}] removed ${r.kind === "branch" ? `branch ${r.branch}` : r.path}`);
  return removals;
}

/** What cleanupJob would remove for the job, without a change. */
async function plannedRemovals(ctx: Ctx, job: Job): Promise<Removal[]> {
  const repo = ctx.project(job).local_path;
  const worktree = join(ctx.config.data_dir, "worktrees", job.id);
  const scratch = join(ctx.config.data_dir, "scratch", job.id);
  if (job.state === "abandoned" && existsSync(worktree) && (await uncommittedFiles(worktree)).length) return [];
  const removals: Removal[] = [];
  if (existsSync(worktree)) removals.push({ job_id: job.id, kind: "worktree", path: worktree });
  if (existsSync(scratch)) removals.push({ job_id: job.id, kind: "scratch", path: scratch });
  if (job.branch && (await branchExists(repo, job.branch)) && (await mayDeleteBranch(repo, job))) {
    removals.push({ job_id: job.id, kind: "branch", branch: job.branch });
  }
  return removals;
}

async function branchExists(repo: string, branch: string): Promise<boolean> {
  return (await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: repo })).code === 0;
}

/** Merged work is in the base branch; declined and done branches go only when they hold no commits. */
async function mayDeleteBranch(repo: string, job: Job): Promise<boolean> {
  if (job.state === "merged") return true;
  if (job.state !== "declined" && job.state !== "done") return false;
  if (!job.base_sha) return false;
  const ahead = await exec("git", ["rev-list", "--count", `${job.base_sha}..refs/heads/${job.branch}`], { cwd: repo });
  return ahead.code === 0 && ahead.stdout.trim() === "0";
}
