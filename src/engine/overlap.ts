import { type Job, type JobEvent, TERMINAL_STATES } from "../store/types.js";
import { matchesAny } from "../util/glob.js";
import type { Ctx } from "./ctx.js";

/** The start of an overlap note: "waits for <id>: both change <file>" (flag `overlap_hold`). */
export const OVERLAP_NOTE_PREFIX = "waits for ";
const OVERLAP_NOTE_MARK = ": both change ";

export function overlapNote(holder: string, file: string): string {
  return `${OVERLAP_NOTE_PREFIX}${holder}${OVERLAP_NOTE_MARK}${file}`;
}

export function isOverlapNote(note: string | null | undefined): boolean {
  return !!note && note.startsWith(OVERLAP_NOTE_PREFIX) && note.includes(OVERLAP_NOTE_MARK);
}

/**
 * The files the job's stored plan changes, in plan order, without duplicates and without the
 * "+" prefix of new files. Null when the job has no stored plan or the plan does not validate.
 * A split part (with `ac_ids`) keeps only the steps whose `covers` include one of its criteria.
 */
export function plannedFiles(ctx: Ctx, job: Job): string[] | null {
  let steps;
  try {
    steps = ctx.storedPlan(job).steps;
  } catch {
    return null;
  }
  const acIds = job.ac_ids;
  if (acIds) steps = steps.filter((step) => step.covers.some((ac) => acIds.includes(ac)));
  const files = new Set<string>();
  for (const step of steps) for (const f of step.files) files.add(f.startsWith("+") ? f.slice(1) : f);
  return [...files];
}

/**
 * True when `job` can hold `waiting`: another job of the same project that is not terminal. The
 * caller only lists jobs past their first Implement run, or admitted in the current tick.
 */
export function isHolder(job: Job, waiting: Job): boolean {
  return job.id !== waiting.id && job.project_id === waiting.project_id && !TERMINAL_STATES.includes(job.state);
}

export interface Holder {
  job: Job;
  files: readonly string[];
}

/**
 * The first holder that shares files with the waiting job, and the shared files in the waiting
 * job's plan order. Files that match a `shared` glob pattern never count as an overlap.
 */
export function findOverlap(
  waitingFiles: readonly string[],
  holders: readonly Holder[],
  shared: readonly string[] = [],
): { holder: Job; files: string[] } | null {
  const own = shared.length ? waitingFiles.filter((f) => !matchesAny(f, shared)) : waitingFiles;
  for (const h of holders) {
    const theirs = new Set(h.files);
    const files = own.filter((f) => theirs.has(f));
    if (files.length) return { holder: h.job, files };
  }
  return null;
}

/** The event that records an overlap hold when `factory_activity` is off (its `held` event needs the flag). */
export const OVERLAP_HELD_EVENT = "overlap_held";

/**
 * The time of the latest overlap hold: the latest `held` (or, with `factory_activity` off,
 * `overlap_held`) event whose reason is file_overlap. Null when there is none.
 */
export function overlapHoldStart(events: readonly JobEvent[]): Date | null {
  let start: string | null = null;
  for (const ev of events) {
    if ((ev.type === "held" || ev.type === OVERLAP_HELD_EVENT) && ev.data.reason === "file_overlap" && (!start || ev.ts > start)) start = ev.ts;
  }
  return start ? new Date(start) : null;
}
