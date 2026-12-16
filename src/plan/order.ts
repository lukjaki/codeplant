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

export const outsideWindowText = (startsAt: string) => `outside the production window, starts ${startsAt}`;
export const pinnedText = (at: string) => `pinned to start at ${at}`;
export const plannedAfterText = (jobId: string) => `planned after ${jobId}`;
