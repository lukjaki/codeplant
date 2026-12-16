import { useSyncExternalStore } from "react";
import { startActivityPolling } from "./activity.ts";
import { api, fetchAllEvents, setUnauthorizedListener, UnauthorizedError } from "./api.ts";
import { applyEvent, emptyFloor, escalationStation, floorFromJobs, withEscalationStation, type FloorState } from "./reducer.ts";
import { advance, indexAtTime, startCursor, type ReplayCursor } from "./replay.ts";
import type { ActivityStatus, JobEvent, Me, Project, Status, StreamMessage } from "./types.ts";

export type Mode = "live" | "replay";

export interface ReplayState {
  loading: boolean;
  events: JobEvent[];
  cursor: ReplayCursor;
  playing: boolean;
  speed: number;
  /** Virtual clock (ms since epoch). */
  time: number;
  t0: number;
  t1: number;
}

export interface AppState {
  auth: "unknown" | "ok" | "unauthorized";
  me: Me | null;
  projects: Project[];
  mode: Mode;
  live: FloorState;
  connected: boolean;
  replay: ReplayState;
  error: string | null;
  status: Status | null;
  /** The factory and job activity; null while the server has `factory_activity` off. */
  activity: ActivityStatus | null;
}

const initialReplay = (): ReplayState => ({
  loading: false,
  events: [],
  cursor: startCursor(),
  playing: false,
  speed: 4,
  time: 0,
  t0: 0,
  t1: 0,
});

let state: AppState = {
  auth: "unknown",
  me: null,
  projects: [],
  mode: "live",
  live: emptyFloor(),
  connected: false,
  replay: initialReplay(),
  error: null,
  status: null,
  activity: null,
};

const listeners = new Set<() => void>();
function set(patch: Partial<AppState> | ((s: AppState) => Partial<AppState>)): void {
  state = { ...state, ...(typeof patch === "function" ? patch(state) : patch) };
  for (const l of listeners) l();
}
export function getState(): AppState {
  return state;
}
export function subscribe(l: () => void): () => void {
  listeners.add(l);
  return () => listeners.delete(l);
}
export function useApp<T>(select: (s: AppState) => T): T {
  return useSyncExternalStore(subscribe, () => select(state));
}

/** The floor currently on screen: live or replay, from the same reducer. */
export function currentFloor(s: AppState): FloorState {
  return s.mode === "replay" ? s.replay.cursor.floor : s.live;
}

setUnauthorizedListener(() => set({ auth: "unauthorized" }));

function report(err: unknown): void {
  if (err instanceof UnauthorizedError) return;
  set({ error: err instanceof Error ? err.message : String(err) });
}

// ---------- live ----------

let source: EventSource | null = null;

export const STATUS_INTERVAL_MS = 60_000;
let statusTimer: ReturnType<typeof setInterval> | null = null;

let stopActivity: (() => void) | null = null;

/**
 * Load the process status for the restart banner. A failure keeps the last known status.
 * When the server has `factory_activity` on, also start polling the factory and job activity.
 */
export async function loadStatus(): Promise<void> {
  try {
    const { status, activityOn } = await api.statusWithSource();
    set({ status });
    if (activityOn && !stopActivity) {
      stopActivity = startActivityPolling({
        load: api.activity,
        onData: (activity) => set({ activity }),
        every: (tick, ms) => {
          const t = setInterval(tick, ms);
          return () => clearInterval(t);
        },
      });
    }
  } catch {
    // an older server has no /api/status; show no banner
  }
}

export async function start(): Promise<void> {
  try {
    const [me, projects] = await Promise.all([api.me(), api.projects()]);
    set({ me, projects, auth: "ok", error: null });
    connect();
    void loadStatus();
    statusTimer ??= setInterval(() => void loadStatus(), STATUS_INTERVAL_MS);
  } catch (err) {
    report(err);
  }
}

function connect(): void {
  source?.close();
  // Until the first snapshot is loaded, buffer stream messages.
  let loaded = false;
  let pending: StreamMessage[] = [];
  const es = new EventSource("/api/stream");
  source = es;
  es.addEventListener("hello", (m) => {
    if (loaded) return; // a browser reconnect: the server replays from Last-Event-ID
    const { lastSeq } = JSON.parse((m as MessageEvent<string>).data) as { lastSeq: number };
    api
      .jobs(true)
      .then((jobs) => {
        let floor = floorFromJobs(jobs, lastSeq);
        for (const msg of pending) floor = applyEvent(floor, msg);
        pending = [];
        loaded = true;
        set({ live: floor, connected: true });
        // Summaries don't say where a job was escalated; look it up so the right machine glows.
        for (const j of jobs.filter((x) => x.state === "escalated")) {
          api.job(j.id).then(
            (d) => set((s) => ({ live: withEscalationStation(s.live, j.id, escalationStation(d.events)) })),
            report,
          );
        }
      })
      .catch(report);
  });
  es.addEventListener("job_event", (m) => {
    const msg = JSON.parse((m as MessageEvent<string>).data) as StreamMessage;
    if (!loaded) pending.push(msg);
    else set((s) => ({ live: applyEvent(s.live, msg) }));
  });
  es.onopen = () => set({ connected: true });
  es.onerror = () => {
    set({ connected: false });
    // The browser reconnects by itself with Last-Event-ID. If it gave up (e.g. 401), probe auth and retry.
    if (es.readyState === EventSource.CLOSED) {
      api.me().then(() => setTimeout(connect, 2000), report);
    }
  };
}

// ---------- replay ----------

let timer: ReturnType<typeof setInterval> | null = null;
const TICK_MS = 50;

export async function enterReplay(): Promise<void> {
  set({ mode: "replay", replay: { ...initialReplay(), loading: true } });
  try {
    const events = await fetchAllEvents();
    const t0 = events.length ? Date.parse(events[0]!.ts) : 0;
    const t1 = events.length ? Date.parse(events[events.length - 1]!.ts) : 0;
    set((s) => ({ replay: { ...s.replay, loading: false, events, t0, t1, time: t0, cursor: advance(startCursor(), events, indexAtTime(events, t0)) } }));
  } catch (err) {
    report(err);
    set((s) => ({ replay: { ...s.replay, loading: false } }));
  }
}

export function exitReplay(): void {
  pause();
  set({ mode: "live", replay: initialReplay() });
}

export function seek(time: number): void {
  set((s) => {
    const r = s.replay;
    const t = Math.max(r.t0, Math.min(r.t1, time));
    return { replay: { ...r, time: t, cursor: advance(r.cursor, r.events, indexAtTime(r.events, t)) } };
  });
}

export function setSpeed(speed: number): void {
  set((s) => ({ replay: { ...s.replay, speed } }));
}

export function play(): void {
  if (timer) return;
  if (state.replay.time >= state.replay.t1) seek(state.replay.t0);
  set((s) => ({ replay: { ...s.replay, playing: true } }));
  timer = setInterval(() => {
    const r = state.replay;
    if (r.time >= r.t1) return pause();
    seek(r.time + TICK_MS * r.speed);
  }, TICK_MS);
}

export function pause(): void {
  if (timer) clearInterval(timer);
  timer = null;
  set((s) => ({ replay: { ...s.replay, playing: false } }));
}
