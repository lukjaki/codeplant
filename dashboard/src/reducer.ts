import { moveDirection, placementOf, stationOfState, type Direction } from "./floor/mapping.ts";
import { STATIONS, type JobEvent, type JobState, type JobSummary, type Station, type StreamMessage } from "./types.ts";

/**
 * Client-side floor state. One pure reducer (`applyEvent`) drives the floor both live
 * (from SSE `job_event` messages) and in replay (from folded `/api/events` pages).
 */

export type CrateStatus = "working" | "waiting" | "queued" | "escalated" | "exiting" | "removed" | "forked";

export interface Move {
  /** seq of the event that caused the move; the renderer starts a tween when this changes. */
  seq: number;
  from: Station | null;
  to: Station | null;
  fromBay: boolean;
  toBay: boolean;
  direction: Direction;
  /** Set when the crate was just forked off a parent by a `split` event. */
  forkedFrom?: string;
}

export interface Crate {
  id: string;
  job: JobSummary;
  /** The machine the crate belongs to (for escalated: the machine lit red). Null once it left. */
  station: Station | null;
  inBay: boolean;
  status: CrateStatus;
  move: Move | null;
  children: string[];
}

export interface FloorState {
  crates: Record<string, Crate>;
  lastSeq: number;
  /** Most recent events, newest last (capped). */
  recent: JobEvent[];
}

export const RECENT_CAP = 200;

export function emptyFloor(): FloorState {
  return { crates: {}, lastSeq: 0, recent: [] };
}

function isTransitionTo(event: JobEvent, to: JobState): boolean {
  return event.type === "state" && event.data["to"] === to;
}

/** Status, station and bay flag for a job snapshot, given what we knew before. */
function locate(job: JobSummary, prev: Crate | undefined, event: JobEvent | null): Pick<Crate, "station" | "inBay" | "status"> {
  const p = placementOf(job.state);
  switch (p.kind) {
    case "working":
    case "queued":
      return { station: p.station, inBay: false, status: p.kind };
    case "waiting":
      return { station: p.station, inBay: true, status: "waiting" };
    case "escalated": {
      let station: Station | null = prev?.station ?? null;
      if (event && isTransitionTo(event, "escalated")) {
        const from = event.data["from"] as JobState | undefined;
        station = (from && stationOfState(from)) ?? station;
      }
      return { station, inBay: true, status: "escalated" };
    }
    case "exit":
      return { station: null, inBay: false, status: "exiting" };
    case "removed":
      return { station: prev?.station ?? null, inBay: prev?.inBay ?? false, status: "removed" };
  }
}

/** Build a floor from a list of job summaries (initial load); no animation. */
export function floorFromJobs(jobs: JobSummary[], lastSeq = 0): FloorState {
  const crates: Record<string, Crate> = {};
  for (const job of jobs) {
    const loc = locate(job, undefined, null);
    crates[job.id] = { id: job.id, job, ...loc, move: null, children: [] };
  }
  // Re-link split children to their parents.
  for (const c of Object.values(crates)) {
    const parent = c.job.parent_job_id ? crates[c.job.parent_job_id] : undefined;
    if (parent) {
      parent.children.push(c.id);
      if (parent.status !== "exiting" && parent.status !== "removed") parent.status = "forked";
    }
  }
  return { crates, lastSeq, recent: [] };
}

function withMove(prev: Crate | undefined, next: Omit<Crate, "move">, seq: number): Crate {
  const fromStation: Station | null = prev ? prev.station : "intake";
  const fromBay = prev?.inBay ?? false;
  const changed = !prev || prev.station !== next.station || prev.inBay !== next.inBay || prev.status !== next.status;
  if (!changed) return { ...next, move: prev?.move ?? null };
  let direction = moveDirection(fromStation, next.station);
  if (next.status === "exiting") direction = "forward";
  return { ...next, move: { seq, from: fromStation, to: next.station, fromBay, toBay: next.inBay, direction } };
}

/**
 * Apply one `job_event` message. `job` is the job's summary *after* the event.
 * Pure: returns a new state, never mutates the input. Events at or below lastSeq are ignored.
 */
export function applyEvent(state: FloorState, msg: StreamMessage): FloorState {
  const { event, job } = msg;
  if (event.seq <= state.lastSeq) return state;
  const crates = { ...state.crates };
  const prev = crates[job.id];

  if (prev?.status === "forked") {
    // A parent that was split stays hidden; its children carry the work.
    crates[job.id] = { ...prev, job };
  } else {
    const loc = locate(job, prev, event);
    let next = withMove(prev, { id: job.id, job, ...loc, children: prev?.children ?? [] }, event.seq);
    if (event.type === "merge_queue" && event.data["action"] === "merged" && next.status !== "exiting") {
      next = withMove(next, { ...next, station: null, inBay: false, status: "exiting" }, event.seq);
    }
    crates[job.id] = next;
  }

  if (event.type === "split") {
    const children = Array.isArray(event.data["children"]) ? (event.data["children"] as unknown[]).map(String) : [];
    const parent = crates[job.id]!;
    for (const childId of children) {
      if (crates[childId]) continue;
      const childJob: JobSummary = { ...job, id: childId, parent_job_id: job.id };
      crates[childId] = {
        id: childId,
        job: childJob,
        station: parent.station,
        inBay: parent.inBay,
        status: parent.status === "forked" ? "working" : parent.status,
        children: [],
        move: {
          seq: event.seq,
          from: parent.station,
          to: parent.station,
          fromBay: parent.inBay,
          toBay: parent.inBay,
          direction: "none",
          forkedFrom: job.id,
        },
      };
    }
    crates[job.id] = { ...parent, status: "forked", children: [...new Set([...parent.children, ...children])] };
  }

  const recent = state.recent.length >= RECENT_CAP ? [...state.recent.slice(1), event] : [...state.recent, event];
  return { crates, lastSeq: event.seq, recent };
}

/** Crates still visible on the floor (not forked away, not gone). */
export function visibleCrates(state: FloorState): Crate[] {
  return Object.values(state.crates).filter((c) => c.status !== "forked");
}

/** Queue badge per machine: crates at the machine on the belt (working or queued). */
export function stationCounts(state: FloorState): Record<Station, number> {
  const counts = Object.fromEntries(STATIONS.map((s) => [s, 0])) as Record<Station, number>;
  for (const c of Object.values(state.crates)) {
    if (c.station && (c.status === "working" || c.status === "queued")) counts[c.station]++;
  }
  return counts;
}

/** Machines that hold at least one escalated job (lit red). */
export function escalatedStations(state: FloorState): Set<Station> {
  const s = new Set<Station>();
  for (const c of Object.values(state.crates)) if (c.status === "escalated" && c.station) s.add(c.station);
  return s;
}

/** All job summaries, newest first. */
export function jobsOf(state: FloorState): JobSummary[] {
  return Object.values(state.crates)
    .map((c) => c.job)
    .sort((a, b) => b.updated_at.localeCompare(a.updated_at));
}

/** The machine a job was escalated at, from its event history (last `state` → escalated). */
export function escalationStation(events: JobEvent[]): Station | null {
  for (let i = events.length - 1; i >= 0; i--) {
    const e = events[i]!;
    if (e.type === "state" && e.data["to"] === "escalated") {
      const from = e.data["from"] as JobState | undefined;
      return from ? stationOfState(from) : null;
    }
  }
  return null;
}

/** Fill in the escalation machine for crates loaded from summaries (which don't carry it). */
export function withEscalationStation(state: FloorState, jobId: string, station: Station | null): FloorState {
  const c = state.crates[jobId];
  if (!c || c.status !== "escalated" || c.station || !station) return state;
  return { ...state, crates: { ...state.crates, [jobId]: { ...c, station } } };
}
