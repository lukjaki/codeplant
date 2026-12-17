import type { Job, JobEvent, JobStore } from "../store/types.js";
import type { HistoryEntry } from "./estimate.js";

/** Past durations and step counts of a project's finished jobs (flag `production_plan`). */

/** The newest finished jobs that history reads. */
export const HISTORY_LIMIT = 50;

/** The step count of a job's stored plan; the engine context's `storedPlan` throws when it is missing or invalid. */
export interface PlanReader {
  storedPlan(job: Job): { steps: readonly unknown[] };
}

export function stepCount(reader: PlanReader, job: Job): number | null {
  try {
    return reader.storedPlan(job).steps.length;
  } catch {
    return null;
  }
}

const stateTo = (e: JobEvent, to: string, from?: readonly string[]) =>
  e.type === "state" && e.data.to === to && (!from || from.includes(String(e.data.from)));

/** When the job's first implement run started after plan approval (or release), from its events. */
export function implementStart(events: readonly JobEvent[]): string | null {
  return events.find((e) => stateTo(e, "implementing", ["awaiting_plan_approval", "awaiting_release"]))?.ts ?? null;
}

/** Plan approval to change request: the state event into implementing to the state event into in_review. */
export function durationOf(events: readonly JobEvent[]): number | null {
  const start = events.find((e) => stateTo(e, "implementing", ["awaiting_plan_approval", "awaiting_release"]));
  if (!start) return null;
  const end = events.find((e) => e.seq > start.seq && stateTo(e, "in_review"));
  if (!end) return null;
  const ms = Date.parse(end.ts) - Date.parse(start.ts);
  return ms >= 0 ? ms : null;
}

/** History of the project's newest finished jobs (with a change request). */
export async function readHistory(store: JobStore, reader: PlanReader, projectId: string): Promise<HistoryEntry[]> {
  const finished = (await store.listJobs({ projectId }))
    .filter((j) => j.cr_number !== null)
    .sort((a, b) => b.created_at.localeCompare(a.created_at))
    .slice(0, HISTORY_LIMIT);
  const out: HistoryEntry[] = [];
  for (const job of finished) {
    const duration = durationOf(await store.listEvents(job.id));
    if (duration !== null) out.push({ duration_ms: duration, steps: stepCount(reader, job) });
  }
  return out;
}
