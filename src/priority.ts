import { isOn } from "./flags.js";
import { PRIORITIES, type Job, type Priority } from "./store/types.js";

/**
 * Ticket priority (flag `ticket_priority`, ticket #46). A person sets it with one of the labels
 * `codeplant:p0` to `codeplant:p3`; no label means p2. Callers check the flag.
 */

export const DEFAULT_PRIORITY: Priority = "p2";
export const DEFAULT_PRIORITY_AGING_MINUTES = 240;

/** The priority labels, highest priority first. */
export const PRIORITY_LABELS: readonly string[] = PRIORITIES.map((p) => `codeplant:${p}`);

/** The priority the labels give: the highest priority label wins, no priority label gives p2. */
export function labelPriority(labels: readonly string[]): Priority {
  const names = new Set(labels.map((l) => l.trim().toLowerCase()));
  return PRIORITIES.find((p) => names.has(`codeplant:${p}`)) ?? DEFAULT_PRIORITY;
}

/**
 * The priority the scheduler uses. A job that has been runnable for longer than `agingMinutes`
 * moves up one level, once, and never above p0. `agingMinutes` null turns aging off.
 */
export function effectivePriority(
  job: Pick<Job, "priority" | "runnable_since">,
  now: Date | string,
  agingMinutes: number | null,
): Priority {
  const base = job.priority ?? DEFAULT_PRIORITY;
  if (agingMinutes === null || !job.runnable_since) return base;
  const since = Date.parse(job.runnable_since);
  const at = typeof now === "string" ? Date.parse(now) : now.getTime();
  if (Number.isNaN(since) || Number.isNaN(at) || at - since <= agingMinutes * 60_000) return base;
  const index = PRIORITIES.indexOf(base);
  return PRIORITIES[Math.max(0, index - 1)] ?? base;
}

/** The patch that gives a split child its parent's priority (empty with the flag off). */
export function inheritedPriority(parent: Pick<Job, "priority">): { priority?: Priority } {
  return isOn("ticket_priority") ? { priority: parent.priority ?? DEFAULT_PRIORITY } : {};
}

/** The patch that sets a new job's priority from its ticket labels (empty with the flag off). */
export function priorityFromLabels(labels: readonly string[]): { priority?: Priority } {
  return isOn("ticket_priority") ? { priority: labelPriority(labels) } : {};
}

/** The index of the priority in PRIORITIES: 0 for p0, 3 for p3. A lower rank starts first. */
export function priorityRank(p: Priority): number {
  return PRIORITIES.indexOf(p);
}

/** Only a job whose ticket has the label p0 skips `review_queue_cap`; an aged job does not (D7). */
export function skipsReviewQueue(job: Pick<Job, "priority">): boolean {
  return job.priority === "p0";
}

/** What `status`, `jobs` and the dashboard need to compute a job's effective priority. */
export interface PriorityClock {
  now: Date;
  /** `limits.priority_aging_minutes` of the project; null turns aging off. */
  agingMinutes(projectId: string): number | null;
}

/** A clock from the configured projects' limits. A project that is not configured has no aging. */
export function priorityClock(
  projects: readonly { id: string; limits: { priority_aging_minutes?: number | null } }[],
  now: Date,
): PriorityClock {
  return {
    now,
    agingMinutes: (projectId) => projects.find((p) => p.id === projectId)?.limits.priority_aging_minutes ?? null,
  };
}

/**
 * The priority fields of the public job shape: empty with the flag off. Without a clock,
 * `effective_priority` equals `priority`.
 */
export function priorityFields(
  job: Pick<Job, "project_id" | "priority" | "runnable_since">,
  clock?: PriorityClock,
): { priority?: Priority; effective_priority?: Priority } {
  if (!isOn("ticket_priority")) return {};
  const priority = job.priority ?? DEFAULT_PRIORITY;
  const effective_priority = clock ? effectivePriority(job, clock.now, clock.agingMinutes(job.project_id)) : priority;
  return { priority, effective_priority };
}

/** "p1 (aged from p2)" for an aged job, else "p2". */
export function priorityText(priority: Priority, effective: Priority): string {
  return priority === effective ? priority : `${effective} (aged from ${priority})`;
}
