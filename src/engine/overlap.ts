import { type Job, TERMINAL_STATES } from "../store/types.js";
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
 */
export function plannedFiles(ctx: Ctx, job: Job): string[] | null {
  let steps;
  try {
    steps = ctx.storedPlan(job).steps;
  } catch {
    return null;
  }
  const files = new Set<string>();
  for (const step of steps) for (const f of step.files) files.add(f.startsWith("+") ? f.slice(1) : f);
  return [...files];
}

/** True when `job` can hold `waiting`: same project, not terminal, past its first Implement run. */
export function isHolder(job: Job, waiting: Job): boolean {
  return job.id !== waiting.id && job.project_id === waiting.project_id && !TERMINAL_STATES.includes(job.state) && job.implement_runs > 0;
}

export interface Holder {
  job: Job;
  files: readonly string[];
}

/** The first holder that shares files with the waiting job, and the shared files in the waiting job's plan order. */
export function findOverlap(waitingFiles: readonly string[], holders: readonly Holder[]): { holder: Job; files: string[] } | null {
  for (const h of holders) {
    const theirs = new Set(h.files);
    const files = waitingFiles.filter((f) => theirs.has(f));
    if (files.length) return { holder: h.job, files };
  }
  return null;
}
