import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { STATIONS } from "../src/engine/stations.js";
import { setFlag } from "../src/flags.js";
import { summary } from "../src/jobs.js";
import { collectFactoryStatus } from "../src/status.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { emptyPlan, type JobPatch, type JobStore, type ProductionPlan } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** The scheduler obeys the production plan (ticket #49, flag `production_plan`). */
describe("production plan scheduler", () => {
  let store: JobStore;
  let root: string;
  let clock: Date;
  let forge: FakeForge;
  const implementStation = STATIONS.implementing;

  beforeEach(() => {
    root = tempDir();
    store = new SqliteStore(":memory:");
    clock = new Date("2026-12-10T14:00:00Z");
    forge = new FakeForge("acme/app", join(root, "origin"));
  });
  afterEach(() => {
    STATIONS.implementing = implementStation;
  });

  function engine(opts: { maxJobs?: number; limits?: Record<string, unknown>; on?: JobStore } = {}) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      max_concurrent_jobs: opts.maxJobs ?? 10,
      projects: [{ id: "app", repo: "acme/app", local_path: join(root, "app"), trigger_allowlist: ["alice"], approvers: ["alice"], timezone: "UTC", limits: opts.limits ?? { max_concurrent: 10, review_queue_cap: 10 } }],
    });
    return new Engine({ config, store: opts.on ?? store, forge: () => forge, driver: () => new ScriptedDriver({}), now: () => clock });
  }
  const make = (n: number, patch: JobPatch, on: JobStore = store) => on.createJob("app", n, patch);
  const plan = (p: Partial<ProductionPlan>, on: JobStore = store) => on.savePlan({ ...emptyPlan("app"), ...p });
  const ids = async (e: Engine) => (await e.runnable()).map((j) => j.id);
  const job = async (id: string) => (await store.getJob(id))!;
  const ready = { state: "implementing", implement_runs: 0 } as const;
  const night = { start: "22:00", end: "06:00" };

  async function mixedJobs(on: JobStore) {
    await make(1, { state: "grilling" }, on);
    await make(2, ready, on);
    await make(3, { state: "verifying", implement_runs: 1 }, on);
    await make(4, { state: "implementing", implement_runs: 1, repair_attempts: 1 }, on);
    await make(5, { state: "planning" }, on);
    await make(6, ready, on);
  }

  it("AC-1 with the flag off, stored plan data does not change the run order", async () => {
    const bare = new SqliteStore(":memory:");
    await mixedJobs(store);
    await mixedJobs(bare);
    await plan({ order: ["app-6", "app-2"], pins: { "app-2": "2026-12-11T02:00:00Z" }, window: night });
    expect(await ids(engine({ maxJobs: 3 }))).toEqual(await ids(engine({ maxJobs: 3, on: bare })));
    expect(await ids(engine())).toEqual(["app-4", "app-3", "app-2", "app-6", "app-5", "app-1"]);
  });

  it("AC-2 with the flag on and no plan, runs start in the same order and ticks as with the flag off", async () => {
    const bare = new SqliteStore(":memory:");
    await mixedJobs(store);
    await mixedJobs(bare);
    const off = [await ids(engine({ maxJobs: 2, on: bare })), await ids(engine({ on: bare }))];
    setFlag("production_plan", true);
    expect([await ids(engine({ maxJobs: 2 })), await ids(engine())]).toEqual(off);
    expect((await store.listJobs()).every((j) => j.queued_reason == null)).toBe(true);
  });

  it("AC-4 B before A in the order with one slot starts B and keeps A queued", async () => {
    setFlag("production_plan", true);
    await make(1, ready);
    await make(2, ready);
    await plan({ order: ["app-2", "app-1"] });
    expect(await ids(engine({ maxJobs: 1 }))).toEqual(["app-2"]);
  });

  it("AC-5 B first in the order but grilling does not block A", async () => {
    setFlag("production_plan", true);
    await make(1, { state: "grilling" });
    await make(2, ready);
    await plan({ order: ["app-1", "app-2"] });
    expect(await ids(engine({ maxJobs: 1 }))).toEqual(["app-2"]);
  });

  it("AC-6 a job past its first implement run runs first by stage order", async () => {
    setFlag("production_plan", true);
    await make(1, ready);
    await make(2, { state: "verifying", implement_runs: 1 });
    await plan({ order: ["app-1", "app-2"] });
    expect(await ids(engine({ maxJobs: 1 }))).toEqual(["app-2"]);
  });

  it("AC-7 a new labelled ticket's job lands at the end of the order", async () => {
    setFlag("production_plan", true);
    await make(1, ready);
    await plan({ order: ["app-1"] });
    forge.addTicket(9, "New", "body", "alice");
    await engine().tick();
    expect((await store.getPlan("app")).order).toEqual(["app-1", "app-9"]);
  });

  it("AC-8 at 14:00 with a 22:00-06:00 window no implement, repair, verify, review or ship run starts, reason 'outside the production window, starts 22:00'", async () => {
    setFlag("production_plan", true);
    await make(1, ready);
    await make(2, { state: "implementing", implement_runs: 1, repair_attempts: 1 });
    await make(3, { state: "verifying", implement_runs: 1 });
    await make(4, { state: "reviewing", implement_runs: 1 });
    await make(5, { state: "shipping", implement_runs: 1 });
    await plan({ window: night });
    expect(await ids(engine())).toEqual([]);
    for (const j of await store.listJobs()) {
      expect(j.queued_reason).toBe("window");
      expect(j.queued_text).toBe("outside the production window, starts 22:00");
    }
    expect((await store.listEvents("app-1")).filter((e) => e.type === "held")).toHaveLength(1);
    await engine().runnable();
    expect((await store.listEvents("app-1")).filter((e) => e.type === "held")).toHaveLength(1);
  });

  it("AC-9 grill, plan and reproduce runs start and the merge queue proceeds outside the window", async () => {
    setFlag("production_plan", true);
    await make(1, { state: "grilling" });
    await make(2, { state: "planning" });
    await make(3, { state: "reproducing" });
    await plan({ window: night });
    expect((await ids(engine())).sort()).toEqual(["app-1", "app-2", "app-3"]);
    // The merge queue runs outside runnable(); a tick with a queued_for_merge job is not held.
    await make(4, { state: "queued_for_merge", implement_runs: 1 });
    await engine().tick();
    expect((await job("app-4")).queued_reason ?? null).toBeNull();
  });

  it("AC-9 outside the window, grill, plan and reproduce runs still obey the project limit, as with no plan", async () => {
    const bare = new SqliteStore(":memory:");
    for (const on of [store, bare]) {
      await make(1, { state: "grilling" }, on);
      await make(2, { state: "planning" }, on);
      await make(3, { state: "reproducing" }, on);
      await make(4, { state: "queued_for_merge", implement_runs: 1 }, on);
    }
    const limits = { max_concurrent: 2, review_queue_cap: 10 };
    const off = await ids(engine({ limits, on: bare }));
    setFlag("production_plan", true);
    await plan({ order: ["app-4", "app-1", "app-2", "app-3"], window: night });
    expect(await ids(engine({ limits }))).toEqual(off);
    expect(off).toEqual(["app-2", "app-3"]);
  });

  it("AC-10 an implement run that started inside the window finishes after the window closes", async () => {
    setFlag("production_plan", true);
    clock = new Date("2026-12-10T05:59:00Z");
    await make(1, ready);
    await plan({ window: night });
    const e = engine();
    STATIONS.implementing = async (ctx, j) => {
      clock = new Date("2026-12-10T06:30:00Z");
      await ctx.store.updateJob(j.id, { state: "verifying", implement_runs: 1 });
      return true;
    };
    await e.tick();
    expect((await job("app-1")).state).toBe("verifying");
    expect((await store.listEvents("app-1")).some((ev) => ev.type === "error")).toBe(false);
    expect(await ids(e)).toEqual([]);
  });

  it("AC-13 an order without a window applies at any time of day", async () => {
    setFlag("production_plan", true);
    await make(1, ready);
    await make(2, ready);
    await plan({ order: ["app-2", "app-1"] });
    for (const t of ["03:00", "14:00", "23:00"]) {
      clock = new Date(`2026-12-10T${t}:00Z`);
      expect(await ids(engine())).toEqual(["app-2", "app-1"]);
    }
  });

  it("AC-14 A pinned to 02:00 stays queued at 01:00 with 'pinned to start at 02:00' while B starts, and A starts at 02:00", async () => {
    setFlag("production_plan", true);
    await make(1, ready);
    await make(2, ready);
    await plan({ order: ["app-1", "app-2"], pins: { "app-1": "2026-12-11T02:00:00.000Z" }, window: night });
    clock = new Date("2026-12-11T01:00:00Z");
    expect(await ids(engine())).toEqual(["app-2"]);
    expect(await job("app-1")).toMatchObject({ queued_reason: "pin", queued_text: "pinned to start at 02:00" });
    clock = new Date("2026-12-11T02:00:00Z");
    expect(await ids(engine())).toEqual(["app-1", "app-2"]);
    expect(await job("app-1")).toMatchObject({ queued_reason: null, queued_text: null });
  });

  it("AC-15 status and /api/jobs report A's reason as 'planned after <B's job id>'", async () => {
    setFlag("production_plan", true);
    setFlag("factory_activity", true);
    await make(1, ready);
    await make(2, ready);
    await make(3, { state: "verifying", implement_runs: 1 });
    await plan({ order: ["app-2", "app-1"] });
    const e = engine({ maxJobs: 1 });
    expect(await ids(e)).toEqual(["app-3"]);
    expect((await job("app-2")).queued_reason).toBe("global_limit");
    expect(summary(await job("app-1"))).toMatchObject({ queued_reason: "plan_order", reason: "planned after app-2" });
    const now = new Date();
    await store.writeHeartbeat({ host: "h", pid: 1, written_at: now.toISOString(), last_tick_at: now.toISOString(), poll_interval_seconds: 60, jobs: [] });
    const { projects } = await collectFactoryStatus(store, e.deps.config.projects, now);
    const a = projects[0]!.in_progress.find((j) => j.id === "app-1");
    expect(a).toMatchObject({ activity: "queued", queued_reason: "plan_order", reason: "planned after app-2" });
  });

  it("AC-7 a split puts the child ids where the parent was", async () => {
    setFlag("production_plan", true);
    const { replaceInOrder } = await import("../src/plan/order.js");
    const p = replaceInOrder({ ...emptyPlan("app"), order: ["app-1", "app-2", "app-3"] }, "app-2", ["app-2-a", "app-2-b"]);
    expect(p.order).toEqual(["app-1", "app-2-a", "app-2-b", "app-3"]);
  });
});
