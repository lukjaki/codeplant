import type { PlanWindow, ProductionPlan } from "../store/types.js";

/**
 * Production window math (flag `production_plan`, D5, D10, D12, D13). Pure functions: the clock
 * and the time zone come in as arguments. An undefined time zone means the server's local zone.
 */

interface Interval {
  start: Date;
  end: Date;
}

export interface WindowState {
  open: boolean;
  /** Today's window: the one open now, or the next one to open. Null when there is no window. */
  today: Interval | null;
  /** When the next window opens, if it is closed now. */
  opensAt: Date | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;

export function parseHm(hm: string): { h: number; m: number } | null {
  const match = /^([01]\d|2[0-3]):([0-5]\d)$/.exec(hm);
  return match ? { h: Number(match[1]), m: Number(match[2]) } : null;
}

/** The local calendar date and time of an instant in a time zone. */
function localParts(at: Date, tz: string | undefined): { y: number; mo: number; d: number; h: number; mi: number } {
  if (!tz) return { y: at.getFullYear(), mo: at.getMonth() + 1, d: at.getDate(), h: at.getHours(), mi: at.getMinutes() };
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
  }).formatToParts(at);
  const get = (type: string) => Number(parts.find((p) => p.type === type)?.value);
  return { y: get("year"), mo: get("month"), d: get("day"), h: get("hour"), mi: get("minute") };
}

/** The instant of a local date and time in a time zone. */
function zoned(y: number, mo: number, d: number, h: number, mi: number, tz: string | undefined): Date {
  if (!tz) return new Date(y, mo - 1, d, h, mi);
  const want = Date.UTC(y, mo - 1, d, h, mi);
  let guess = want;
  for (let i = 0; i < 2; i++) {
    const p = localParts(new Date(guess), tz);
    guess += want - Date.UTC(p.y, p.mo - 1, p.d, p.h, p.mi);
  }
  return new Date(guess);
}

/** The local "HH:MM" of an instant in a time zone. */
export function formatHm(at: Date, tz: string | undefined): string {
  const p = localParts(at, tz);
  return `${String(p.h).padStart(2, "0")}:${String(p.mi).padStart(2, "0")}`;
}

/** The regular windows that start on the local days around `now`. */
function regularWindows(window: PlanWindow, tz: string | undefined, now: Date): Interval[] {
  const s = parseHm(window.start);
  const e = parseHm(window.end);
  if (!s || !e) return [];
  const today = localParts(now, tz);
  const crosses = e.h * 60 + e.m <= s.h * 60 + s.m;
  const out: Interval[] = [];
  for (let offset = -1; offset <= 2; offset++) {
    const day = new Date(Date.UTC(today.y, today.mo - 1, today.d + offset));
    const [y, mo, d] = [day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate()];
    const next = new Date(Date.UTC(y, mo - 1, d + (crosses ? 1 : 0)));
    out.push({
      start: zoned(y, mo, d, s.h, s.m, tz),
      end: zoned(next.getUTCFullYear(), next.getUTCMonth() + 1, next.getUTCDate(), e.h, e.m, tz),
    });
  }
  return out;
}

/** Every window around `now`, with today's override in place of the regular window it changes. */
function windows(plan: ProductionPlan, tz: string | undefined, now: Date): Interval[] {
  if (!plan.window) return [];
  const regular = regularWindows(plan.window, tz, now);
  const o = plan.override;
  if (!o || now.getTime() >= Date.parse(o.end)) return regular;
  const override = { start: new Date(o.start), end: new Date(o.end) };
  return [...regular.filter((w) => w.end <= override.start || w.start >= override.end), override].sort((a, b) => +a.start - +b.start);
}

/** Whether the project's window is open at `now`. No window means always open (D13). */
export function windowState(plan: ProductionPlan, tz: string | undefined, now: Date): WindowState {
  if (!plan.window) return { open: true, today: null, opensAt: null };
  const all = windows(plan, tz, now);
  const current = all.find((w) => w.start <= now && now < w.end);
  if (current) return { open: true, today: current, opensAt: null };
  const next = all.find((w) => w.start > now) ?? null;
  return { open: false, today: next, opensAt: next?.start ?? null };
}

/** The first instant at or after `from` that is inside a window (D12). */
export function firstOpenAt(plan: ProductionPlan, tz: string | undefined, from: Date): Date {
  const state = windowState(plan, tz, from);
  return state.open ? from : (state.opensAt ?? from);
}

export type OverrideResult = { ok: true; override: ProductionPlan["override"] } | { ok: false; error: string };

/** 'Start now' (D10): open today's window at `now` and keep its usual end. Changes nothing if it is open or unset. */
export function startNow(plan: ProductionPlan, tz: string | undefined, now: Date): OverrideResult {
  const state = windowState(plan, tz, now);
  if (!plan.window || state.open || !state.today) return { ok: true, override: plan.override };
  return { ok: true, override: { start: now.toISOString(), end: state.today.end.toISOString() } };
}

/**
 * 'Extend tonight' (D10): a new end for today's window, later than its usual end and at most 24
 * hours after it opens. `end` is an ISO instant or a local "HH:MM" (the first such time after the window opens).
 */
export function extendTonight(plan: ProductionPlan, tz: string | undefined, now: Date, end: string): OverrideResult {
  if (!plan.window) return { ok: false, error: "the project has no production window" };
  const today = windowState(plan, tz, now).today;
  if (!today) return { ok: false, error: "no window to extend" };
  const usual = regularWindows(plan.window, tz, now).find((w) => w.start < today.end && w.end > today.start) ?? today;
  let at: Date;
  const hm = parseHm(end);
  if (hm) {
    const p = localParts(today.start, tz);
    at = zoned(p.y, p.mo, p.d, hm.h, hm.m, tz);
    if (at <= today.start) at = new Date(at.getTime() + DAY_MS);
  } else {
    at = new Date(end);
    if (Number.isNaN(at.getTime())) return { ok: false, error: "end must be HH:MM or an ISO date and time" };
  }
  if (at <= usual.end) return { ok: false, error: `the new end must be later than the usual end ${formatHm(usual.end, tz)}` };
  if (at.getTime() - today.start.getTime() > DAY_MS) return { ok: false, error: "the new end must be at most 24 hours after the window opens" };
  return { ok: true, override: { start: today.start.toISOString(), end: at.toISOString() } };
}
