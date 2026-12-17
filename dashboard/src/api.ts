import { probeStatus } from "./activity.ts";
import type { ActivityStatus, JobDetail, JobEvent, JobSummary, Ledger, Me, PlanLayout, PlanResponse, Project, ReplayFrom, StationStats, Status } from "./types.ts";

/** Thrown for any 401 so the app can show the forge sign-in button. */
export class UnauthorizedError extends Error {
  constructor() {
    super("unauthenticated");
    this.name = "UnauthorizedError";
  }
}

async function request(path: string, init?: RequestInit): Promise<Response> {
  const res = await fetch(path, { credentials: "same-origin", ...init });
  if (res.status === 401) {
    onUnauthorized();
    throw new UnauthorizedError();
  }
  if (!res.ok) throw new Error(`${init?.method ?? "GET"} ${path}: ${res.status}`);
  return res;
}

async function json<T>(path: string, init?: RequestInit): Promise<T> {
  return (await request(path, init)).json() as Promise<T>;
}

let unauthorizedListener: () => void = () => {};
export function setUnauthorizedListener(fn: () => void): void {
  unauthorizedListener = fn;
}
function onUnauthorized(): void {
  unauthorizedListener();
}

const enc = encodeURIComponent;

export const api = {
  me: () => json<Me>("/api/me"),
  projects: () => json<Project[]>("/api/projects"),
  // With the `factory_activity` flag on, the restart status is at /api/processes; otherwise it is at /api/status.
  status: () => json<Status>("/api/processes").catch((err: unknown) => (err instanceof UnauthorizedError ? Promise.reject(err) : json<Status>("/api/status"))),
  /** The restart status, and whether the server has `factory_activity` on (/api/processes answered). */
  statusWithSource: () => probeStatus((path) => json<unknown>(path), (err) => err instanceof UnauthorizedError),
  /** With `factory_activity` on: the factory line and the activity of each job. */
  activity: () => json<ActivityStatus>("/api/status"),
  jobs: (all = true) => json<JobSummary[]>(`/api/jobs${all ? "?all=1" : ""}`),
  job: (id: string) => json<JobDetail>(`/api/jobs/${enc(id)}`),
  runFile: async (id: string, run: string, file: string) =>
    (await request(`/api/jobs/${enc(id)}/runs/${enc(run)}/${file.split("/").map(enc).join("/")}`)).text(),
  events: (after: number, limit = 5000) => json<JobEvent[]>(`/api/events?after=${after}&limit=${limit}`),
  ledger: (projectId: string) => json<Ledger>(`/api/ledger?project=${enc(projectId)}`),
  stations: () => json<StationStats[]>("/api/stations"),
  /** With `production_plan` on: the project's plan. With the flag off the server answers 404. */
  plan: (projectId: string) => json<PlanResponse>(`/api/projects/${enc(projectId)}/plan`),
  /** With `production_plan` on: the chart layout of the project's plan. */
  planLayout: (projectId: string) => json<PlanLayout>(`/api/projects/${enc(projectId)}/plan/layout`),
  cancel: (id: string) => json<{ ok: boolean }>(`/api/jobs/${enc(id)}/cancel`, { method: "POST" }),
  replay: (id: string, from: ReplayFrom) =>
    json<{ ok: boolean }>(`/api/jobs/${enc(id)}/replay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from }),
    }),
};

/** Fetch the whole replay feed, page by page. */
export async function fetchAllEvents(limit = 5000, onPage?: (n: number) => void): Promise<JobEvent[]> {
  const all: JobEvent[] = [];
  let after = 0;
  for (;;) {
    const page = await api.events(after, limit);
    all.push(...page);
    onPage?.(all.length);
    if (page.length < limit) break;
    after = page[page.length - 1]!.seq;
  }
  return all;
}
