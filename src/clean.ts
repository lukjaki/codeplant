import type { Config } from "./config.js";
import { Ctx } from "./engine/ctx.js";
import { sweep, type SweepRemoval } from "./engine/sweep.js";
import type { Job, JobStore } from "./store/types.js";

export interface CleanOptions {
  config: Config;
  store: JobStore;
  /** Report what a real pass removes and change nothing. */
  dryRun?: boolean;
  /** One line of output for each removal or skipped job. */
  print: (line: string) => void;
  /** Progress and errors of the sweep (the CLI sends them to stderr). */
  log?: (message: string) => void;
  now?: Date;
}

/**
 * `codeplant clean` (flag `job_cleanup`, ticket #25): one sweep pass outside the factory.
 * A terminal job that changed state less than limits.stall_minutes ago is skipped, because a
 * human may still look at it. Returns the process exit code.
 */
export async function runClean(opts: CleanOptions): Promise<number> {
  const now = opts.now ?? new Date();
  const dryRun = opts.dryRun ?? false;
  const ctx = new Ctx({
    config: opts.config,
    store: opts.store,
    forge: () => {
      throw new Error("codeplant clean does not use the forge");
    },
    driver: () => {
      throw new Error("codeplant clean does not run agents");
    },
    log: opts.log,
  });

  const removals = await sweep(ctx, {
    running: new Set<string>(),
    now,
    dryRun,
    skip: (job) => recentReason(ctx, job, now),
    onSkip: (job, reason) => opts.print(`skipped ${job.id}: ${reason}`),
  });
  for (const r of removals) opts.print(`${dryRun ? "would remove" : "removed"} ${describe(r)}`);
  return 0;
}

/** The skip reason when the job's last state event is newer than the project's stall_minutes. */
async function recentReason(ctx: Ctx, job: Job, now: Date): Promise<string | null> {
  const last = (await ctx.store.listEvents(job.id)).filter((e) => e.type === "state").at(-1);
  const project = ctx.config.projects.find((p) => p.id === job.project_id);
  if (!last || !project) return null;
  const minutes = project.limits.stall_minutes;
  const age = now.getTime() - Date.parse(last.ts);
  if (age >= minutes * 60_000) return null;
  return `became ${job.state} ${Math.floor(age / 60_000)} minute(s) ago, less than limits.stall_minutes (${minutes}); run clean again later`;
}

function describe(r: SweepRemoval): string {
  return r.kind === "branch" ? `branch ${r.branch}` : r.path;
}
