import { describe, expect, it } from "vitest";
import { setFlag } from "../src/flags.js";
import type { Estimate } from "../src/plan/estimate.js";
import { layoutPlan, type LayoutInput } from "../src/plan/layout.js";
import { emptyPlan, type Job, type JobPatch, newJob, type ProductionPlan } from "../src/store/types.js";

const HOUR = 3_600_000;
const job = (n: number, init: JobPatch = { state: "awaiting_plan_approval" }): Job => newJob("app", n, "2026-12-01T00:00:00Z", { id: `app-${n}`, ...init });
const est = (hours: number): Estimate => ({ low_ms: hours * HOUR * 0.5, high_ms: hours * HOUR });
const night = (plan: Partial<ProductionPlan>): ProductionPlan => ({ ...emptyPlan("app"), window: { start: "22:00", end: "06:00" }, ...plan });
const run = (input: Partial<LayoutInput> & Pick<LayoutInput, "plan" | "jobs" | "now">) =>
  layoutPlan({ timezone: "UTC", slots: 1, estimates: {}, ...input });
const startOf = (l: ReturnType<typeof layoutPlan>, id: string) => l.bars.find((b) => b.job_id === id)?.start;

describe("plan layout (flag production_plan)", () => {
  const jobs = [job(1), job(2), job(3)];
  const estimates = { "app-1": est(2), "app-2": est(2), "app-3": est(2) };

  it("AC-25 unpinned bars pack to the left inside the window in order", () => {
    setFlag("production_plan", true);
    const l = run({ plan: night({ order: ["app-2", "app-1", "app-3"] }), jobs, estimates, now: new Date("2026-12-10T14:00:00Z") });
    expect(l.bars.map((b) => [b.job_id, b.start])).toEqual([
      ["app-2", "2026-12-10T22:00:00.000Z"],
      ["app-1", "2026-12-11T00:00:00.000Z"],
      ["app-3", "2026-12-11T02:00:00.000Z"],
    ]);
    expect(l.bars[0]!.end_low).toBe("2026-12-10T23:00:00.000Z");
    expect(l.bars[0]!.end_high).toBe("2026-12-11T00:00:00.000Z");
    // two slots: two bars side by side
    const two = run({ plan: night({ order: ["app-1", "app-2", "app-3"] }), jobs, estimates, slots: 2, now: new Date("2026-12-10T14:00:00Z") });
    expect(two.bars.map((b) => b.start)).toEqual(["2026-12-10T22:00:00.000Z", "2026-12-10T22:00:00.000Z", "2026-12-11T00:00:00.000Z"]);
    expect(two.windows).toEqual([{ start: "2026-12-10T22:00:00.000Z", end: "2026-12-11T06:00:00.000Z" }]);
  });

  it("AC-25 no bar starts outside a window", () => {
    setFlag("production_plan", true);
    const many = Array.from({ length: 9 }, (_, i) => job(i + 1));
    const l = run({ plan: night({ order: many.map((j) => j.id) }), jobs: many, estimates: Object.fromEntries(many.map((j) => [j.id, est(3)])), now: new Date("2026-12-10T14:00:00Z") });
    expect(l.bars).toHaveLength(9);
    for (const b of l.bars) {
      const h = new Date(b.start).getUTCHours();
      expect(h >= 22 || h < 6, b.start).toBe(true);
      expect(new Date(b.end_high).getTime() - new Date(b.start).getTime()).toBe(3 * HOUR);
    }
    // 3h bars in an 8h window: two per night
    expect(l.bars[2]!.start).toBe("2026-12-11T22:00:00.000Z");
  });

  it("AC-25 a pinned bar starts at the first time at or after its pin that is inside a window, also for a pin outside the window", () => {
    setFlag("production_plan", true);
    const now = new Date("2026-12-10T14:00:00Z");
    const inside = run({ plan: night({ order: ["app-1", "app-2"], pins: { "app-1": "2026-12-11T01:30:00.000Z" } }), jobs, estimates, slots: 2, now });
    expect(startOf(inside, "app-1")).toBe("2026-12-11T01:30:00.000Z");
    expect(startOf(inside, "app-2")).toBe("2026-12-10T22:00:00.000Z");
    const outside = run({ plan: night({ order: ["app-1"], pins: { "app-1": "2026-12-11T10:00:00.000Z" } }), jobs, estimates, now });
    expect(startOf(outside, "app-1")).toBe("2026-12-11T22:00:00.000Z");
  });

  it("AC-25 a pinned bar inside a window does not block later unpinned bars, which fill the time before it", () => {
    setFlag("production_plan", true);
    const now = new Date("2026-12-10T14:00:00Z");
    const l = run({ plan: night({ order: ["app-1", "app-2", "app-3"], pins: { "app-1": "2026-12-11T02:00:00.000Z" } }), jobs, estimates, now });
    expect(l.bars.map((b) => [b.job_id, b.start])).toEqual([
      ["app-1", "2026-12-11T02:00:00.000Z"],
      ["app-2", "2026-12-10T22:00:00.000Z"],
      ["app-3", "2026-12-11T00:00:00.000Z"],
    ]);
    // a bar that does not fit before the pinned bar goes after it
    const long = run({ plan: night({ order: ["app-1", "app-2"], pins: { "app-1": "2026-12-11T02:00:00.000Z" } }), jobs, estimates: { ...estimates, "app-2": est(5) }, now });
    expect(startOf(long, "app-1")).toBe("2026-12-11T02:00:00.000Z");
    expect(Date.parse(startOf(long, "app-2")!)).toBeGreaterThanOrEqual(Date.parse("2026-12-11T04:00:00.000Z"));
  });

  it("AC-28 each bar has its stage: plan, implement, verify, review or waiting for a human", () => {
    setFlag("production_plan", true);
    const staged = [job(1, { state: "implementing", implement_runs: 1 }), job(2, { state: "planning" }), job(3)];
    const l = run({ plan: night({ order: ["app-1", "app-2", "app-3"] }), jobs: staged, estimates, now: new Date("2026-12-10T22:30:00Z") });
    expect(l.bars.map((b) => [b.job_id, b.stage])).toEqual([
      ["app-1", "implement"],
      ["app-2", "plan"],
      ["app-3", "human"],
    ]);
  });

  it("AC-26 a running job past its estimate moves later bars right and puts the last bar in the next window, marked as moved", () => {
    setFlag("production_plan", true);
    const running = [job(1, { state: "verifying", implement_runs: 1 }), job(2), job(3)];
    const plan = night({ order: ["app-1", "app-2", "app-3"] });
    const started = { "app-1": "2026-12-10T22:00:00.000Z" };
    const first = run({ plan, jobs: running, estimates, started, now: new Date("2026-12-10T22:30:00Z") });
    expect(first.bars.map((b) => b.start)).toEqual(["2026-12-10T22:00:00.000Z", "2026-12-11T00:00:00.000Z", "2026-12-11T02:00:00.000Z"]);
    expect(first.moved).toEqual([]);
    const later = run({ plan: { ...plan, baseline: first.baseline }, jobs: running, estimates, started, now: new Date("2026-12-11T03:00:00Z") });
    expect(later.bars.map((b) => [b.job_id, b.start, b.moved])).toEqual([
      ["app-1", "2026-12-10T22:00:00.000Z", false],
      ["app-2", "2026-12-11T03:00:00.000Z", false],
      ["app-3", "2026-12-11T22:00:00.000Z", true],
    ]);
    expect(later.bars[0]!.end_high).toBe("2026-12-11T03:00:00.000Z");
    expect(later.moved).toEqual(["app-3"]);
    expect(later.baseline["app-3"]).toBe("2026-12-10T22:00:00.000Z");
  });

  it("AC-26 every job in the order has a bar after reflow", () => {
    setFlag("production_plan", true);
    const long = [job(1, { state: "implementing", implement_runs: 1 }), job(2), job(3)];
    const l = run({ plan: night({ order: ["app-1", "app-2", "app-3"] }), jobs: long, estimates: { "app-1": est(30), "app-2": est(12), "app-3": est(1) }, started: { "app-1": "2026-12-10T22:00:00.000Z" }, now: new Date("2026-12-11T05:00:00Z") });
    expect(l.bars.map((b) => b.job_id)).toEqual(["app-1", "app-2", "app-3"]);
    // a bar longer than a whole window starts at a window start
    expect(startOf(l, "app-2")).toBe("2026-12-12T22:00:00.000Z");
  });

  it("AC-26 no pinned bar starts before its pin after reflow", () => {
    setFlag("production_plan", true);
    const pinned = [job(1, { state: "verifying", implement_runs: 1 }), job(2), job(3)];
    const plan = night({ order: ["app-1", "app-2", "app-3"], pins: { "app-3": "2026-12-11T04:00:00.000Z" } });
    for (const now of ["2026-12-10T22:30:00Z", "2026-12-11T01:00:00Z", "2026-12-11T05:00:00Z"]) {
      const l = run({ plan, jobs: pinned, estimates, started: { "app-1": "2026-12-10T22:00:00.000Z" }, now: new Date(now) });
      expect(Date.parse(startOf(l, "app-3")!)).toBeGreaterThanOrEqual(Date.parse("2026-12-11T04:00:00.000Z"));
    }
  });

  it("AC-26 a bar is marked as moved when its window is later than its baseline window", () => {
    setFlag("production_plan", true);
    const plan = night({ order: ["app-1"], baseline: { "app-1": "2026-12-09T22:00:00.000Z" } });
    const l = run({ plan, jobs, estimates, now: new Date("2026-12-10T14:00:00Z") });
    expect(l.bars[0]!.moved).toBe(true);
    const same = run({ plan: { ...plan, baseline: { "app-1": "2026-12-10T22:00:00.000Z" } }, jobs, estimates, now: new Date("2026-12-10T14:00:00Z") });
    expect(same.bars[0]!.moved).toBe(false);
  });

  it("AC-27 an empty baseline gives no moved marks and records the current windows", () => {
    setFlag("production_plan", true);
    const many = Array.from({ length: 5 }, (_, i) => job(i + 1));
    const l = run({ plan: night({ order: many.map((j) => j.id) }), jobs: many, estimates: Object.fromEntries(many.map((j) => [j.id, est(3)])), now: new Date("2026-12-10T14:00:00Z") });
    expect(l.moved).toEqual([]);
    expect(l.bars.every((b) => !b.moved)).toBe(true);
    expect(l.baseline).toEqual({
      "app-1": "2026-12-10T22:00:00.000Z",
      "app-2": "2026-12-10T22:00:00.000Z",
      "app-3": "2026-12-11T22:00:00.000Z",
      "app-4": "2026-12-11T22:00:00.000Z",
      "app-5": "2026-12-12T22:00:00.000Z",
    });
  });
});
