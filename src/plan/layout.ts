import { type Job, type JobState, type ProductionPlan, TERMINAL_STATES } from "../store/types.js";
import type { Estimate } from "./estimate.js";
import { startedImplement } from "./order.js";
import { windowState } from "./window.js";

/**
 * The production plan chart layout (flag `production_plan`, D12, D15, D16). Pure: the clock comes
 * in as an argument. Bars pack to the left into one lane per project concurrency slot, in plan order.
 * The high end of each estimate decides whether a bar fits in a window.
 */

export interface Bar {
  job_id: string;
  state: JobState;
  start: string;
  end_low: string;
  end_high: string;
  /** Reflow put the bar in a later window than its baseline window (D16). */
  moved: boolean;
}

export interface LayoutInput {
  plan: ProductionPlan;
  timezone: string | undefined;
  now: Date;
  /** The jobs of the project; jobs in the order that are not here get no bar. */
  jobs: readonly Job[];
  estimates: Readonly<Record<string, Estimate>>;
  /** Bars that run at the same time: the project's max_concurrent. */
  slots: number;
  /** When each job past its first implement run started it (ISO). Missing: now. */
  started?: Readonly<Record<string, string>>;
}

export interface Layout {
  bars: Bar[];
  windows: { start: string; end: string }[];
  /** The baseline with an entry for every bar: the stored one, plus the current window for new bars. */
  baseline: Record<string, string>;
  moved: string[];
}

const DONE: readonly JobState[] = ["in_review", "queued_for_merge", "escalated", ...TERMINAL_STATES];
const MAX_HOPS = 60;

/** The window that contains `at`, or null when there is no window (always open). */
function windowAt(plan: ProductionPlan, tz: string | undefined, at: Date): { start: Date; end: Date } | null {
  const s = windowState(plan, tz, at);
  return s.open ? s.today : null;
}

/** The first instant at or after `from` inside a window. */
function openAt(plan: ProductionPlan, tz: string | undefined, from: Date): Date {
  const s = windowState(plan, tz, from);
  return s.open ? from : (s.opensAt ?? from);
}

/**
 * Where a bar of `duration` starts at or after `from`: the first time inside a window where it fits
 * before the window ends (D12). A bar longer than a whole window starts at a window start.
 */
function place(plan: ProductionPlan, tz: string | undefined, from: Date, duration: number): Date {
  let t = openAt(plan, tz, from);
  for (let i = 0; i < MAX_HOPS; i++) {
    const w = windowAt(plan, tz, t);
    if (!w) return t;
    if (t.getTime() + duration <= w.end.getTime()) return t;
    if (duration >= w.end.getTime() - w.start.getTime() && t.getTime() === w.start.getTime()) return t;
    t = openAt(plan, tz, w.end);
  }
  return t;
}

export function layoutPlan(input: LayoutInput): Layout {
  const { plan, timezone: tz, now, estimates, slots } = input;
  const jobs = new Map(input.jobs.map((j) => [j.id, j]));
  const lanes: number[] = Array.from({ length: Math.max(1, slots) }, () => now.getTime());
  const bars: Bar[] = [];
  const est = (id: string): Estimate => estimates[id] ?? { low_ms: 0, high_ms: 0 };
  const iso = (ms: number) => new Date(ms).toISOString();
  const order = plan.order.filter((id) => jobs.has(id));
  // Jobs on the floor keep their place: a running job ends at the later of its estimated end and now.
  for (const id of order) {
    const job = jobs.get(id)!;
    if (!startedImplement(job)) continue;
    const start = Date.parse(input.started?.[id] ?? now.toISOString());
    const e = est(id);
    const done = DONE.includes(job.state);
    const low = done ? start + e.low_ms : Math.max(start + e.low_ms, now.getTime());
    const high = done ? start + e.high_ms : Math.max(start + e.high_ms, now.getTime());
    if (!done) {
      const lane = lanes.indexOf(Math.min(...lanes));
      lanes[lane] = Math.max(lanes[lane]!, high);
    }
    bars.push({ job_id: id, state: job.state, start: iso(start), end_low: iso(low), end_high: iso(high), moved: false });
  }
  // The rest pack to the left in order; a pin means "not before" (D12).
  for (const id of order) {
    const job = jobs.get(id)!;
    if (startedImplement(job)) continue;
    const e = est(id);
    const lane = lanes.indexOf(Math.min(...lanes));
    const pin = plan.pins[id] ? Date.parse(plan.pins[id]) : -Infinity;
    const start = place(plan, tz, new Date(Math.max(lanes[lane]!, pin, now.getTime())), e.high_ms).getTime();
    lanes[lane] = start + e.high_ms;
    bars.push({ job_id: id, state: job.state, start: iso(start), end_low: iso(start + e.low_ms), end_high: iso(start + e.high_ms), moved: false });
  }
  bars.sort((a, b) => order.indexOf(a.job_id) - order.indexOf(b.job_id));
  // Moved marks (D16): a bar whose window starts later than its baseline window.
  const baseline: Record<string, string> = {};
  const moved: string[] = [];
  for (const bar of bars) {
    const w = windowAt(plan, tz, new Date(bar.start));
    if (!w) continue;
    const current = w.start.toISOString();
    const before = plan.baseline?.[bar.job_id];
    baseline[bar.job_id] = before ?? current;
    if (before && Date.parse(current) > Date.parse(before)) {
      bar.moved = true;
      moved.push(bar.job_id);
    }
  }
  return { bars, windows: windowsUntil(plan, tz, now, bars), baseline, moved };
}

/** The windows from today's window to the end of the last bar. */
function windowsUntil(plan: ProductionPlan, tz: string | undefined, now: Date, bars: readonly Bar[]): Layout["windows"] {
  const last = Math.max(now.getTime(), ...bars.map((b) => Date.parse(b.end_high)));
  const out: Layout["windows"] = [];
  let w = windowState(plan, tz, now).today;
  for (let i = 0; w && w.start.getTime() <= last && i < MAX_HOPS; i++) {
    out.push({ start: w.start.toISOString(), end: w.end.toISOString() });
    const next = windowState(plan, tz, w.end).today;
    w = next && next.start > w.start ? next : null;
  }
  return out;
}
