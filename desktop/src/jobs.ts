import { TERMINAL_STATES, WAITING_STATES } from "../../src/store/types.js";
import { type ServerAddress, serverUrl } from "./address.js";
import type { Http } from "./ports.js";

/** The part of a job summary the app uses. */
export interface JobInfo {
  id: string;
  project_id: string;
  ticket_number: number;
  state: string;
  work_type?: string;
  parent_job_id?: string;
  queued_reason?: string;
  reason?: string;
  cr_url?: string;
  escalation_reason?: string;
  updated_at?: string;
  repair_attempts?: number;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A job waits on a human when its state starts with `awaiting_`. */
export function isWaiting(state: string): boolean {
  return state.startsWith("awaiting_");
}

/** Include manual reviews and escalations in the floor and menu bar inbox. */
export function needsAttention(state: string): boolean {
  return isWaiting(state) || state === "in_review" || state === "escalated";
}

/** An active job holds a process: its state is neither a waiting state nor a final state (D8). */
export function isActive(state: string): boolean {
  return !(WAITING_STATES as readonly string[]).includes(state) && !(TERMINAL_STATES as readonly string[]).includes(state);
}

/** The number of jobs that wait on a human, over all projects. */
export function waitingCount(jobs: readonly JobInfo[]): number {
  return jobs.filter((j) => isWaiting(j.state)).length;
}

function toJobInfo(v: unknown): JobInfo | undefined {
  if (!isRecord(v)) return undefined;
  const { id, project_id, ticket_number, state } = v;
  if (typeof id !== "string" || typeof project_id !== "string" || typeof ticket_number !== "number" || typeof state !== "string") {
    return undefined;
  }
  const job: JobInfo = { id, project_id, ticket_number, state };
  for (const key of ["work_type", "parent_job_id", "queued_reason", "reason", "cr_url", "escalation_reason", "updated_at"] as const) {
    if (typeof v[key] === "string") job[key] = v[key];
  }
  if (typeof v.repair_attempts === "number") job.repair_attempts = v.repair_attempts;
  return job;
}

/** Reads the job list of every project from GET /api/jobs. Items without the expected fields are dropped. */
export async function fetchJobs(http: Http, address: ServerAddress): Promise<JobInfo[]> {
  const r = await http.getJson(serverUrl(address, "/api/jobs"));
  if (r.status !== 200) throw new Error(`GET /api/jobs answered ${r.status}`);
  if (!Array.isArray(r.body)) return [];
  return r.body.flatMap((item) => toJobInfo(item) ?? []);
}

/**
 * Applies one job update: the data of a `job_event` message from /api/stream ({ event, job }), or a bare job.
 * Returns a new list with the job replaced or added; a message without a valid job leaves the list as it is.
 */
export function applyJobUpdate(jobs: readonly JobInfo[], message: unknown): JobInfo[] {
  const job = isRecord(message) ? ("job" in message ? toJobInfo(message.job) : toJobInfo(message)) : undefined;
  if (!job) return [...jobs];
  const i = jobs.findIndex((j) => j.id === job.id);
  if (i < 0) return [...jobs, job];
  return jobs.map((j, k) => (k === i ? job : j));
}
