import type { BacklogPlacement, Job, JobState, ProductionPlan } from "../store/types.js";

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

/** The pending backlog placement for a ticket, if an operator added the ticket to the chart. */
export function backlogPlacement(plan: ProductionPlan, ticket: number): BacklogPlacement | null {
  return (plan.backlog ?? []).find((p) => p.ticket === ticket) ?? null;
}

/**
 * Put a new job where the operator placed its backlog issue: before `before` while that job is
 * still in the order, else at the end. The placement is used up.
 */
export function placeFromBacklog(plan: ProductionPlan, job: Pick<Job, "id" | "ticket_number">): ProductionPlan {
  const placement = backlogPlacement(plan, job.ticket_number);
  if (!placement) return plan;
  const order = plan.order.filter((id) => id !== job.id);
  const at = placement.before === null ? -1 : order.indexOf(placement.before);
  order.splice(at < 0 ? order.length : at, 0, job.id);
  return { ...plan, order, backlog: (plan.backlog ?? []).filter((p) => p !== placement) };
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

/** A job's sibling dependencies; `depends_on` may be absent or null for a job with none. */
export type JobDeps = { readonly depends_on?: readonly string[] | null };

/**
 * The dependency facts the order checks need: a map or record from job id to job,
 * or a list of jobs with an `id`.
 */
export type DependsOn =
  | ReadonlyMap<string, JobDeps>
  | Readonly<Record<string, JobDeps>>
  | readonly (JobDeps & { readonly id: string })[];

/** A lookup from job id to its `depends_on`, for any form of `DependsOn`. */
function dependsOnOf(jobs: DependsOn): (id: string) => readonly string[] {
  let map: ReadonlyMap<string, JobDeps>;
  if (jobs instanceof Map) map = jobs;
  else if (Array.isArray(jobs)) map = new Map((jobs as readonly (JobDeps & { id: string })[]).map((j) => [j.id, j]));
  else map = new Map(Object.entries(jobs as Record<string, JobDeps>));
  return (id) => map.get(id)?.depends_on ?? [];
}

/**
 * The connected items of an order that breaks dependencies (AC-21): each job placed before a job
 * in its `depends_on`, plus that dependency. The list also takes in every dependency of a connected
 * item that the order places after the first connected item. It is sorted in dependency order.
 */
export function dependencyConflicts(order: readonly string[], jobs: DependsOn): string[] {
  const at = new Map(order.map((id, i) => [id, i]));
  const dependsOn = dependsOnOf(jobs);
  const deps = (id: string) => dependsOn(id).filter((d) => at.has(d));
  const connected = new Set<string>();
  for (const id of order) {
    for (const d of deps(id)) {
      if (at.get(d)! > at.get(id)!) connected.add(id).add(d);
    }
  }
  if (!connected.size) return [];
  const first = Math.min(...[...connected].map((id) => at.get(id)!));
  const queue = [...connected];
  while (queue.length) {
    for (const d of deps(queue.pop()!)) {
      if (!connected.has(d) && at.get(d)! > first) {
        connected.add(d);
        queue.push(d);
      }
    }
  }
  return dependencyOrder([...connected], order, jobs);
}

/** Move the jobs `ids` together, in dependency order, before the job `before` (or to the end for null) (AC-22). */
export function moveTogether(order: readonly string[], ids: readonly string[], before: string | null, jobs: DependsOn): string[] {
  const rest = order.filter((id) => !ids.includes(id));
  const at = before === null ? -1 : rest.indexOf(before);
  rest.splice(at < 0 ? rest.length : at, 0, ...dependencyOrder(ids, order, jobs));
  return rest;
}

/** Sort `ids` so that each job comes after its dependencies; ties keep their place in `order`. */
function dependencyOrder(ids: readonly string[], order: readonly string[], jobs: DependsOn): string[] {
  const rank = (id: string) => (order.includes(id) ? order.indexOf(id) : order.length);
  const left = [...ids].sort((a, b) => rank(a) - rank(b));
  const dependsOn = dependsOnOf(jobs);
  const out: string[] = [];
  while (left.length) {
    const i = left.findIndex((id) => dependsOn(id).every((d) => !left.includes(d) || d === id));
    out.push(...left.splice(i < 0 ? 0 : i, 1));
  }
  return out;
}
