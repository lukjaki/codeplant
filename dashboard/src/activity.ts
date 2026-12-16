// The factory activity on the dashboard (flag `factory_activity`, on the server). This module is
// React-free and imports only types, so the root tests can import it.
import type { Activity, ActivityLabel, ActivityStatus, FactoryStatus, Status } from "./types.ts";

/** How often the dashboard reloads the factory and job activity. */
export const ACTIVITY_INTERVAL_MS = 10_000;

const pad = (n: number) => String(n).padStart(2, "0");

/** Local HH:MM, with the local date in front when the day is before today (as `codeplant status`). */
function clockTime(iso: string, now: Date): string {
  const t = new Date(iso);
  const hhmm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const sameDay = t.getFullYear() === now.getFullYear() && t.getMonth() === now.getMonth() && t.getDate() === now.getDate();
  return sameDay || t > now ? hhmm : `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${hhmm}`;
}

/** The header line: the same texts as the first line of `codeplant status`. */
export function factoryLineText(factory: FactoryStatus, now: Date): string {
  if (factory.running) {
    if (!factory.last_tick_at) return "factory running";
    const ago = Math.max(0, Math.round((now.getTime() - Date.parse(factory.last_tick_at)) / 1000));
    return `factory running (last tick ${ago} s ago)`;
  }
  if (factory.host === null) return "factory has not run yet";
  return factory.last_tick_at ? `factory not running since ${clockTime(factory.last_tick_at, now)}` : "factory not running";
}

export interface JobActivity {
  activity: Activity;
  reason: string | null;
  working_seconds: number | null;
  station: string | null;
  station_seconds: number | null;
  last_activity_seconds: number | null;
  last_action: string | null;
  label: ActivityLabel | null;
}

/** Job id → its activity, for the in-progress jobs that have one. */
export function activityByJob(status: ActivityStatus): Map<string, JobActivity> {
  const out = new Map<string, JobActivity>();
  for (const p of status.projects) {
    for (const j of p.in_progress) {
      if (!j.activity) continue;
      out.set(j.id, {
        activity: j.activity,
        reason: j.reason ?? null,
        working_seconds: j.working_seconds ?? null,
        station: j.station ?? null,
        station_seconds: j.station_seconds ?? null,
        last_activity_seconds: j.last_activity_seconds ?? null,
        last_action: j.last_action ?? null,
        label: j.label ?? null,
      });
    }
  }
  return out;
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** "working for 12m", "queued: review queue full" or "factory not running". */
export function jobActivityText(a: JobActivity): string {
  if (a.activity === "working") return `working for ${duration(a.working_seconds ?? 0)}`;
  if (a.activity === "queued") return `queued: ${a.reason ?? "waiting for the next tick"}`;
  return "factory not running";
}

/** "implement · 4m in station · last activity 20s ago · editing src/a.ts", or null without run activity. */
export function jobRunText(a: JobActivity): string | null {
  if (a.station_seconds === null || a.last_activity_seconds === null || a.last_action === null) return null;
  const parts = [`${duration(a.station_seconds)} in station`, `last activity ${duration(a.last_activity_seconds)} ago`, a.last_action];
  return (a.station ? [a.station, ...parts] : parts).join(" · ");
}

/** Job id → "quiet" or "stalled", for the floor badges. Active jobs and jobs without a label get no entry. */
export function floorBadges(byJob: ReadonlyMap<string, JobActivity>): Map<string, "quiet" | "stalled"> {
  const out = new Map<string, "quiet" | "stalled">();
  for (const [id, a] of byJob) if (a.label === "quiet" || a.label === "stalled") out.set(id, a.label);
  return out;
}

export interface ActivityPolling {
  load(): Promise<ActivityStatus>;
  onData(status: ActivityStatus): void;
  /** Schedules `tick` every `ms`; returns a function that cancels it. */
  every(tick: () => void, ms: number): () => void;
}

/** Loads the activity at once and then every ACTIVITY_INTERVAL_MS. A failed load keeps the last data. Returns a stop function. */
export function startActivityPolling({ load, onData, every }: ActivityPolling): () => void {
  let stopped = false;
  const tick = () => {
    load().then(
      (data) => {
        if (!stopped) onData(data);
      },
      () => {},
    );
  };
  tick();
  const cancel = every(tick, ACTIVITY_INTERVAL_MS);
  return () => {
    stopped = true;
    cancel();
  };
}

/**
 * Loads the restart status. It tries /api/processes first, then /api/status (as `api.status()`).
 * `activityOn` is true only when /api/processes answered: the server has `factory_activity` on.
 * An error that `passThrough` accepts (a 401) is thrown without the fallback.
 */
export async function probeStatus(
  get: (path: string) => Promise<unknown>,
  passThrough: (err: unknown) => boolean = () => false,
): Promise<{ status: Status; activityOn: boolean }> {
  try {
    return { status: (await get("/api/processes")) as Status, activityOn: true };
  } catch (err) {
    if (passThrough(err)) throw err;
    return { status: (await get("/api/status")) as Status, activityOn: false };
  }
}
