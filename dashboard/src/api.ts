import { probeStatus } from "./activity.ts";
import type { ActivityStatus, BacklogIssue, JobDetail, JobEvent, JobSummary, Ledger, Me, PlanChangeResponse, PlanLayout, PlanOrderResult, PlanResponse, Project, ReplayFrom, StationStats, Status } from "./types.ts";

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
  /** With `production_plan` on: set the plan order. A 409 with connected items comes back as `{ ok: false, connected }`. */
  planOrder: async (projectId: string, order: string[]): Promise<PlanOrderResult> => {
    const path = `/api/projects/${enc(projectId)}/plan/order`;
    const res = await fetch(path, { credentials: "same-origin", ...post({ order }) });
    if (res.status === 409) {
      const body = (await res.json()) as { error?: unknown; connected?: unknown };
      if (Array.isArray(body.connected)) {
        return { ok: false, error: String(body.error ?? ""), connected: body.connected.filter((id): id is string => typeof id === "string") };
      }
    }
    if (res.status === 401) {
      onUnauthorized();
      throw new UnauthorizedError();
    }
    if (!res.ok) throw new Error(`POST ${path}: ${res.status}`);
    return { ok: true, ...((await res.json()) as PlanChangeResponse) };
  },
  /** Move the connected items together, in dependency order, before `before` (null: to the end). */
  planMove: (projectId: string, jobIds: string[], before: string | null) => planPost(projectId, "move", { job_ids: jobIds, before }),
  /** Pin a job to start at an ISO time, or clear the pin with null. */
  planPin: (projectId: string, jobId: string, at: string | null) => planPost(projectId, "pin", { job_id: jobId, at }),
  /** Set the production window as HH:MM in the project timezone, or remove it with null. */
  planWindow: (projectId: string, window: { start: string; end: string } | null) => planPost(projectId, "window", { window }),
  planStartNow: (projectId: string) => planPost(projectId, "start-now", {}),
  /** With `production_plan` on: open issues without the trigger label. The server reads them with its own forge access. */
  planBacklog: async (projectId: string): Promise<BacklogIssue[]> =>
    (await json<{ issues: BacklogIssue[] }>(`/api/projects/${enc(projectId)}/plan/backlog`)).issues,
  /** With `production_plan` on: add a backlog issue to the chart before `before` (null: at the end). The server adds the label. */
  planBacklogAdd: (projectId: string, ticket: number, before: string | null) => planPost(projectId, "backlog-add", { ticket, before }),
  /** With `production_plan` on: take a job off the chart. The server removes the label and abandons the job. */
  planBacklogRemove: (projectId: string, jobId: string) => planPost(projectId, "backlog-remove", { job_id: jobId }),
  /** Extend today's window to `end` (HH:MM or an ISO time). */
  planExtend: (projectId: string, end: string) => planPost(projectId, "extend", { end }),
  cancel: (id: string) => json<{ ok: boolean }>(`/api/jobs/${enc(id)}/cancel`, { method: "POST" }),
  replay: (id: string, from: ReplayFrom) =>
    json<{ ok: boolean }>(`/api/jobs/${enc(id)}/replay`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ from }),
    }),
};

function post(body: unknown): RequestInit {
  return { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) };
}

function planPost(projectId: string, action: string, body: unknown): Promise<PlanChangeResponse> {
  return json<PlanChangeResponse>(`/api/projects/${enc(projectId)}/plan/${action}`, post(body));
}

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
