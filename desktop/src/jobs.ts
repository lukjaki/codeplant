import { TERMINAL_STATES, WAITING_STATES } from "../../src/store/types.js";
import { type ServerAddress, serverUrl } from "./address.js";
import { requireDesktopApp } from "./flag.js";
import type { Http } from "./ports.js";

/** The part of a job summary the app uses. */
export interface JobInfo {
  id: string;
  project_id: string;
  ticket_number: number;
  state: string;
}

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A job waits on a human when its state starts with `awaiting_`. */
export function isWaiting(state: string): boolean {
  requireDesktopApp();
  return state.startsWith("awaiting_");
}

/** An active job holds a process: its state is neither a waiting state nor a final state (D8). */
export function isActive(state: string): boolean {
  requireDesktopApp();
  return !(WAITING_STATES as readonly string[]).includes(state) && !(TERMINAL_STATES as readonly string[]).includes(state);
}

/** The number of jobs that wait on a human, over all projects. */
export function waitingCount(jobs: readonly JobInfo[]): number {
  requireDesktopApp();
  return jobs.filter((j) => isWaiting(j.state)).length;
}

function toJobInfo(v: unknown): JobInfo | undefined {
  if (!isRecord(v)) return undefined;
  const { id, project_id, ticket_number, state } = v;
  if (typeof id !== "string" || typeof project_id !== "string" || typeof ticket_number !== "number" || typeof state !== "string") {
    return undefined;
  }
  return { id, project_id, ticket_number, state };
}

/** Reads the job list of every project from GET /api/jobs. Items without the expected fields are dropped. */
export async function fetchJobs(http: Http, address: ServerAddress): Promise<JobInfo[]> {
  requireDesktopApp();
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
  requireDesktopApp();
  const job = isRecord(message) ? ("job" in message ? toJobInfo(message.job) : toJobInfo(message)) : undefined;
  if (!job) return [...jobs];
  const i = jobs.findIndex((j) => j.id === job.id);
  if (i < 0) return [...jobs, job];
  return jobs.map((j, k) => (k === i ? job : j));
}
