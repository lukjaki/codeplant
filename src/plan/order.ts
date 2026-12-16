import type { Job, JobState, ProductionPlan } from "../store/types.js";

/** Order rules and reason texts of the production plan (flag `production_plan`, D8, D15). */

const PAST_IMPLEMENT: readonly JobState[] = ["verifying", "reviewing", "shipping", "in_review", "queued_for_merge", "merged", "done"];

/** A job past its first implement run is on the floor: the plan no longer moves or pins it. */
export function startedImplement(job: Job): boolean {
  return job.implement_runs > 0 || PAST_IMPLEMENT.includes(job.state);
}

/** A run that the plan order and pins control: the job's first implement run. */
export function isFirstImplement(job: Job): boolean {
  return job.state === "implementing" && job.implement_runs === 0 && job.repair_attempts === 0;
}

/** Runs the production window stops (D6): implement (also repair), verify, review and ship. */
export function windowLimited(job: Job): boolean {
  return ["implementing", "verifying", "reviewing", "shipping"].includes(job.state);
}

/** Add a job at the end of a non-empty order. An empty order stays empty (no plan set). */
export function appendToOrder(plan: ProductionPlan, jobId: string): ProductionPlan {
  if (!plan.order.length || plan.order.includes(jobId)) return plan;
  return { ...plan, order: [...plan.order, jobId] };
}

/** A split puts the child ids, in dependency order, where the parent's id was. */
export function replaceInOrder(plan: ProductionPlan, parentId: string, childIds: readonly string[]): ProductionPlan {
  const at = plan.order.indexOf(parentId);
  if (at < 0) return plan;
  const rest = plan.order.filter((id) => id !== parentId && !childIds.includes(id));
  rest.splice(at, 0, ...childIds);
  return { ...plan, order: rest };
}

/**
 * The started jobs that an order change moves (AC-20). The change keeps the jobs of a longest
 * common subsequence in place and moves the rest. A started job counts as moved if it is added,
 * removed, or left out of at least one longest common subsequence. So a move of another job past
 * a started job does not move the started job, but a swap of two neighbours moves both.
 */
export function movedStartedJobs(before: readonly string[], after: readonly string[], started: (id: string) => boolean): string[] {
  // Job ids are unique in an order, so the longest common subsequence is the longest increasing
  // run of before-indexes, read in the after order.
  const at = new Map(before.map((id, i) => [id, i]));
  const common = (skip: string | null) =>
    longestIncreasing(after.filter((id) => id !== skip && at.has(id)).map((id) => at.get(id)!));
  const full = common(null);
  return [...new Set([...before, ...after])].filter(
    (id) => started(id) && (!before.includes(id) || !after.includes(id) || common(id) === full),
  );
}

/** Length of the longest strictly increasing subsequence. */
function longestIncreasing(xs: readonly number[]): number {
  const tails: number[] = [];
  for (const x of xs) {
    let lo = 0;
    let hi = tails.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (tails[mid]! < x) lo = mid + 1;
      else hi = mid;
    }
    tails[lo] = x;
  }
  return tails.length;
}

export const outsideWindowText = (startsAt: string) => `outside the production window, starts ${startsAt}`;
export const pinnedText = (at: string) => `pinned to start at ${at}`;
export const plannedAfterText = (jobId: string) => `planned after ${jobId}`;
