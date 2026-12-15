import { existsSync, readdirSync, readFileSync, rmSync, statSync } from "node:fs";
import { join } from "node:path";
import { type Job, TERMINAL_STATES } from "../store/types.js";
import { exec, git } from "../util/exec.js";
import { cleanupJob, type Removal } from "./cleanup.js";
import type { Ctx } from "./ctx.js";

/** One thing the sweep removed: the per-job cleanup's removals, orphan directories and old agent logs. */
export type SweepRemoval =
  | Removal
  | { job_id: null; kind: "orphan_worktree" | "orphan_scratch"; path: string; fallback?: boolean }
  | { job_id: string; kind: "runs"; path: string };

export interface SweepOptions {
  /** Ids of jobs that a station runs for now; the sweep leaves them alone. */
  running?: ReadonlySet<string>;
  now?: Date;
  /** Report what the sweep would remove and change nothing (`codeplant clean --dry-run`). */
  dryRun?: boolean;
  /** A reason to leave a terminal job alone (no cleanup, no retention), or null. */
  skip?: (job: Job) => Promise<string | null> | string | null;
  /** Called once for each job that `skip` leaves alone. */
  onSkip?: (job: Job, reason: string) => void;
}

const DAY_MS = 24 * 60 * 60 * 1000;

/**
 * One pass over data_dir (flag `job_cleanup`, ticket #25): clean terminal jobs, remove worktree
 * and scratch directories that belong to no job, prune each clone's worktree list, and apply
 * data_retention_days to jobs/<id>/runs/. The job history in jobs/<id> otherwise stays.
 */
export async function sweep(ctx: Ctx, opts: SweepOptions = {}): Promise<SweepRemoval[]> {
  const running = opts.running ?? new Set<string>();
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun ?? false;
  const removals: SweepRemoval[] = [];
  const skipped = new Set<string>();

  for (const job of await ctx.store.listJobs({ states: [...TERMINAL_STATES] })) {
    if (running.has(job.id) || job.cleaned_at) continue;
    if (opts.skip) {
      const reason = await opts.skip(job);
      if (reason !== null) {
        skipped.add(job.id);
        opts.onSkip?.(job, reason);
        continue;
      }
    }
    try {
      removals.push(...(await cleanupJob(ctx, job, { dryRun })));
    } catch (e) {
      ctx.log(`[${job.id}] cleanup failed: ${(e as Error).message}`);
    }
  }

  const jobs = await ctx.store.listJobs();
  const known = new Set(jobs.map((j) => j.id));
  removals.push(...(await removeOrphans(ctx, known, dryRun)));
  for (const project of dryRun ? [] : ctx.config.projects) {
    try {
      await git(project.local_path, "worktree", "prune");
    } catch (e) {
      ctx.log(`[${project.id}] git worktree prune failed: ${(e as Error).message}`);
    }
  }

  const days = ctx.config.data_retention_days;
  if (days !== undefined) {
    for (const job of jobs) {
      if (!TERMINAL_STATES.includes(job.state) || running.has(job.id) || skipped.has(job.id)) continue;
      const removal = await removeOldRuns(ctx, job, now.getTime() - days * DAY_MS, dryRun);
      if (removal) removals.push(removal);
    }
  }
  return removals;
}

async function removeOrphans(ctx: Ctx, known: ReadonlySet<string>, dryRun: boolean): Promise<SweepRemoval[]> {
  const removals: SweepRemoval[] = [];
  const keepScratch = new Set(ctx.config.projects.map((p) => `merge-${p.id}`));

  for (const name of subdirectories(join(ctx.config.data_dir, "worktrees"))) {
    if (known.has(name)) continue;
    const path = join(ctx.config.data_dir, "worktrees", name);
    if (dryRun) {
      removals.push({ job_id: null, kind: "orphan_worktree", path });
      continue;
    }
    const fallback = !(await removeWorktree(path));
    if (fallback) {
      rmSync(path, { recursive: true, force: true });
      ctx.log(`sweep: fallback delete of ${path} without git (not a registered worktree)`);
    } else {
      ctx.log(`sweep: removed orphan worktree ${path}`);
    }
    removals.push({ job_id: null, kind: "orphan_worktree", path, fallback });
  }

  for (const name of subdirectories(join(ctx.config.data_dir, "scratch"))) {
    if (known.has(name) || keepScratch.has(name)) continue;
    const path = join(ctx.config.data_dir, "scratch", name);
    if (dryRun) {
      removals.push({ job_id: null, kind: "orphan_scratch", path });
      continue;
    }
    rmSync(path, { recursive: true, force: true });
    ctx.log(`sweep: removed orphan scratch directory ${path}`);
    removals.push({ job_id: null, kind: "orphan_scratch", path });
  }
  return removals;
}

/** `git worktree remove --force` in the clone that the directory's .git file names. False when that is not possible. */
async function removeWorktree(path: string): Promise<boolean> {
  const clone = owningClone(path);
  if (!clone || !existsSync(clone)) return false;
  return (await exec("git", ["worktree", "remove", "--force", path], { cwd: clone })).code === 0;
}

/** A worktree's .git file holds `gitdir: <clone>/.git/worktrees/<name>`. */
function owningClone(path: string): string | null {
  const dotGit = join(path, ".git");
  try {
    if (!statSync(dotGit).isFile()) return null;
    const match = /^gitdir:\s*(.+?)[\\/]\.git[\\/]worktrees[\\/][^\\/]+\s*$/m.exec(readFileSync(dotGit, "utf8"));
    return match?.[1] ?? null;
  } catch {
    return null;
  }
}

/** Delete jobs/<id>/runs/ when the job became terminal before `cutoff` (ms since the epoch). */
async function removeOldRuns(ctx: Ctx, job: Job, cutoff: number, dryRun: boolean): Promise<SweepRemoval | null> {
  const runs = join(ctx.config.data_dir, "jobs", job.id, "runs");
  if (!existsSync(runs)) return null;
  const terminal = (await ctx.store.listEvents(job.id)).filter(
    (e) => e.type === "state" && TERMINAL_STATES.includes(e.data.to as Job["state"]),
  );
  const last = terminal.at(-1);
  if (!last || Date.parse(last.ts) >= cutoff) return null;
  if (dryRun) return { job_id: job.id, kind: "runs", path: runs };
  rmSync(runs, { recursive: true, force: true });
  await ctx.event(job, "runs_removed", { path: runs, terminal_at: last.ts });
  ctx.log(`[${job.id}] removed ${runs}`);
  return { job_id: job.id, kind: "runs", path: runs };
}

function subdirectories(dir: string): string[] {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true })
    .filter((d) => d.isDirectory())
    .map((d) => d.name);
}
