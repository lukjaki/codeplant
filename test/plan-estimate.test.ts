import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { estimateFor, type HistoryEntry } from "../src/plan/estimate.js";
import { readHistory } from "../src/plan/history.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { Job } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";
import { planMd } from "./plan-fixtures.js";

const MIN = 60_000;
const HOUR = 60 * MIN;

describe("plan estimates (flag production_plan)", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("AC-23 a job without a plan gets the median with 3 or more finished jobs, and 1 to 3 hours with fewer", () => {
    setFlag("production_plan", true);
    const h = (hours: number): HistoryEntry => ({ duration_ms: hours * HOUR, steps: null });
    expect(estimateFor(null, [])).toEqual({ low_ms: HOUR, high_ms: 3 * HOUR });
    expect(estimateFor(null, [h(5), h(7)])).toEqual({ low_ms: HOUR, high_ms: 3 * HOUR });
    expect(estimateFor(null, [h(5), h(1), h(9)])).toEqual({ low_ms: 5 * HOUR, high_ms: 5 * HOUR });
    expect(estimateFor(null, [h(2), h(4), h(1), h(9)])).toEqual({ low_ms: 3 * HOUR, high_ms: 3 * HOUR });
  });

  it("AC-24 a job with N plan steps gets the 25th to 75th percentile per step times N, and 20N to 60N minutes with fewer than 3 finished jobs", () => {
    setFlag("production_plan", true);
    expect(estimateFor(4, [])).toEqual({ low_ms: 80 * MIN, high_ms: 240 * MIN });
    expect(estimateFor(4, [{ duration_ms: HOUR, steps: 2 }, { duration_ms: HOUR, steps: null }])).toEqual({ low_ms: 80 * MIN, high_ms: 240 * MIN });
    // per step: 10, 20, 30, 40, 50 minutes → 25th = 20, 75th = 40
    const history = [10, 20, 30, 40, 50].map((m) => ({ duration_ms: 2 * m * MIN, steps: 2 }));
    expect(estimateFor(3, history)).toEqual({ low_ms: 60 * MIN, high_ms: 120 * MIN });
  });

  async function setup() {
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [{ id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"] }],
    });
    const store = new SqliteStore(":memory:");
    const engine = new Engine({ config, store, forge: () => new FakeForge(), driver: () => new ScriptedDriver({}) });
    vi.useFakeTimers({ toFake: ["Date"] });
    const at = (iso: string) => vi.setSystemTime(new Date(iso));
    /** A finished job: plan approval at `from`, change request `hours` later. */
    const finished = async (ticket: number, from: string, hours: number, steps: number | null): Promise<Job> => {
      const job = await store.createJob("app", ticket, { state: "awaiting_plan_approval" });
      at(from);
      await store.appendEvent(job.id, "state", { from: "planning", to: "awaiting_plan_approval" });
      await store.appendEvent(job.id, "state", { from: "awaiting_plan_approval", to: "implementing" });
      at(new Date(Date.parse(from) + hours * HOUR).toISOString());
      await store.appendEvent(job.id, "state", { from: "reviewing", to: "in_review" });
      if (steps !== null) writeFileSync(join(engine.ctx.jobDir(job), "plan.md"), planMd(steps));
      return store.updateJob(job.id, { state: "merged", cr_number: ticket });
    };
    return { store, engine, finished };
  }

  it("AC-23 history reads plan-approval-to-change-request durations from a SqliteStore with real events", async () => {
    setFlag("production_plan", true);
    const { store, engine, finished } = await setup();
    await finished(1, "2026-12-01T10:00:00Z", 2, null);
    await finished(2, "2026-12-02T10:00:00Z", 4, null);
    await finished(3, "2026-12-03T10:00:00Z", 6, null);
    await store.createJob("app", 4, { state: "implementing" });
    const history = await readHistory(store, engine.ctx, "app");
    expect(history.map((h) => h.duration_ms).sort((a, b) => a - b)).toEqual([2 * HOUR, 4 * HOUR, 6 * HOUR]);
    expect(estimateFor(null, history)).toEqual({ low_ms: 4 * HOUR, high_ms: 4 * HOUR });
  });

  it("AC-24 history reads the step count of each finished job from its stored plan.md", async () => {
    setFlag("production_plan", true);
    const { store, engine, finished } = await setup();
    await finished(1, "2026-12-01T10:00:00Z", 2, 4);
    await finished(2, "2026-12-02T10:00:00Z", 3, 3);
    await finished(3, "2026-12-03T10:00:00Z", 1, null);
    const history = await readHistory(store, engine.ctx, "app");
    expect(history.map((h) => h.steps).sort()).toEqual([3, 4, null]);
  });
});
