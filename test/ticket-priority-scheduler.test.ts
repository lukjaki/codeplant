import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { effectivePriority } from "../src/priority.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { Job, JobStore } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** Scheduler order and limits by ticket priority (ticket #46, flag `ticket_priority`). */
describe("scheduler with ticket priority", () => {
  const NOW = new Date("2026-12-17T12:00:00.000Z");
  const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
  let store: JobStore;
  let root: string;

  beforeEach(() => {
    root = tempDir();
    store = new SqliteStore(":memory:");
  });

  function engine(opts: { maxJobs?: number; project?: string; limits?: Record<string, unknown>; now?: () => Date } = {}) {
    const id = opts.project ?? "app";
    const config = parseConfig({
      data_dir: join(root, "data"),
      max_concurrent_jobs: opts.maxJobs ?? 10,
      projects: [
        { id, repo: `acme/${id}`, local_path: join(root, id), trigger_allowlist: ["alice"], approvers: ["alice"], limits: opts.limits ?? {} },
      ],
    });
    const forge = new FakeForge(`acme/${id}`, join(root, "origin"));
    return new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}), now: opts.now ?? (() => NOW) });
  }

  const job = async (id: string) => (await store.getJob(id))!;
  const held = async (id: string) => (await store.listEvents(id)).filter((e) => e.type === "held");
  const pickedIds = async (e: Engine) => (await e.runnable()).map((j) => j.id);
  /** Station runs that started in earlier ticks hold their slots. */
  const markRunning = (e: Engine, ids: string[]) => {
    const running = (e as unknown as { running: Map<string, number> }).running;
    for (const id of ids) running.set(id, Date.now());
  };

  /** Run the test once per scheduler pass: `factory_activity` off and on. */
  const bothPasses = (name: string, body: () => Promise<void>) => {
    for (const activity of [false, true]) {
      it(`${name} (factory_activity ${activity ? "on" : "off"})`, async () => {
        if (activity) setFlag("factory_activity", true);
        await body();
      });
    }
  };

  bothPasses("AC-7 one free slot: a newer p1 job in grilling starts before an older p2 job in shipping", async () => {
    setFlag("ticket_priority", true);
    await store.createJob("app", 1, { state: "shipping", priority: "p2" });
    await store.createJob("app", 2, { state: "grilling", priority: "p1" });
    expect(await pickedIds(engine({ maxJobs: 1 }))).toEqual(["app-2"]);
  });

  bothPasses("AC-8 one free slot: of two p2 jobs, the shipping job starts before the grilling job and before an older p3 repair job", async () => {
    setFlag("ticket_priority", true);
    // Without priority ordering, the older p3 repair job would start first.
    await store.createJob("app", 1, { state: "shipping", priority: "p3", repair_attempts: 1 });
    await store.createJob("app", 2, { state: "grilling", priority: "p2" });
    await store.createJob("app", 3, { state: "shipping", priority: "p2" });
    expect(await pickedIds(engine({ maxJobs: 1 }))).toEqual(["app-3"]);
  });

  bothPasses("AC-9 one free slot: of two p2 jobs in the same stage, the job with repair_attempts > 0 starts, not an older p3 repair job", async () => {
    setFlag("ticket_priority", true);
    // Without priority ordering, the older p3 repair job would start first.
    await store.createJob("app", 1, { state: "verifying", priority: "p3", repair_attempts: 2 });
    await store.createJob("app", 2, { state: "verifying", priority: "p2" });
    await store.createJob("app", 3, { state: "verifying", priority: "p2", repair_attempts: 1 });
    expect(await pickedIds(engine({ maxJobs: 1 }))).toEqual(["app-3"]);
  });

  bothPasses("AC-10 flag off: the older p2 shipping job starts before the newer p0 grilling job, which starts first with the flag on", async () => {
    await store.createJob("app", 1, { state: "shipping", priority: "p2" });
    await store.createJob("app", 2, { state: "grilling", priority: "p0" });
    expect(await pickedIds(engine({ maxJobs: 1 }))).toEqual(["app-1"]);
    // The flag alone makes the difference: with it on, the same jobs start in priority order.
    setFlag("ticket_priority", true);
    expect(await pickedIds(engine({ maxJobs: 1 }))).toEqual(["app-2"]);
  });

  bothPasses("AC-11 aging 240: a p2 job runnable for 241 minutes counts as p1 and starts before a later p1 job in an earlier stage", async () => {
    setFlag("ticket_priority", true);
    await store.createJob("app", 1, { state: "grilling", priority: "p1", runnable_since: minutesAgo(10) });
    await store.createJob("app", 2, { state: "shipping", priority: "p2", runnable_since: minutesAgo(241) });
    expect(await pickedIds(engine({ maxJobs: 1, limits: { priority_aging_minutes: 240 } }))).toEqual(["app-2"]);
  });

  it("AC-11 without the aging boost the p1 job starts first", async () => {
    setFlag("ticket_priority", true);
    await store.createJob("app", 1, { state: "grilling", priority: "p1", runnable_since: minutesAgo(10) });
    await store.createJob("app", 2, { state: "shipping", priority: "p2", runnable_since: minutesAgo(239) });
    expect(await pickedIds(engine({ maxJobs: 1, limits: { priority_aging_minutes: 240 } }))).toEqual(["app-1"]);
  });

  it("AC-13 a job runnable for 300 minutes starts a station run, enters its next station state, and has no aging boost", async () => {
    setFlag("ticket_priority", true);
    let clock = NOW;
    const e = engine({ now: () => clock });
    await store.createJob("app", 1, { state: "planning", priority: "p2", runnable_since: minutesAgo(300) });
    expect(effectivePriority(await job("app-1"), NOW, 240)).toBe("p1");
    const patches: Array<Record<string, unknown>> = [];
    const update = store.updateJob.bind(store);
    store.updateJob = (id, patch) => (patches.push(patch), update(id, patch));
    // The station run fails here (no repository), which does not matter: the clock restarts when it starts.
    await (e as unknown as { runStation(j: Job): Promise<boolean> }).runStation(await job("app-1"));
    expect(patches[0]).toEqual({ runnable_since: NOW.toISOString() });
    expect(Date.parse((await job("app-1")).runnable_since!)).toBe(NOW.getTime());
    clock = new Date(NOW.getTime() + 60_000);
    const moved = await e.ctx.transition(await store.updateJob("app-1", { state: "planning", runnable_since: minutesAgo(300) }), "implementing");
    expect(moved.runnable_since).toBe(clock.toISOString());
    expect(effectivePriority(moved, clock, 240)).toBe("p2");
  });

  it("AC-13 flag off: transition and runStation do not write runnable_since", async () => {
    const e = engine();
    await store.createJob("app", 1, { state: "planning" });
    await (e as unknown as { runStation(j: Job): Promise<boolean> }).runStation(await job("app-1"));
    expect("runnable_since" in (await job("app-1"))).toBe(false);
    const moved = await e.ctx.transition(await store.updateJob("app-1", { state: "planning" }), "implementing");
    expect("runnable_since" in moved).toBe(false);
  });

  /** A change request waits in review, so `review_queue_cap` 1 is full. */
  async function fullReviewQueue(newJob: Partial<Job>) {
    await store.createJob("app", 1, { state: "in_review", implement_runs: 1 });
    await store.createJob("app", 2, { state: "implementing", implement_runs: 0, ...newJob });
  }

  bothPasses("AC-15 review queue full: a p0-labelled job in implementing with implement_runs 0 starts", async () => {
    setFlag("ticket_priority", true);
    await fullReviewQueue({ priority: "p0" });
    expect(await pickedIds(engine({ limits: { review_queue_cap: 1 } }))).toEqual(["app-2"]);
  });

  it("AC-15 a p0 job that skips the cap still counts in the review queue", async () => {
    setFlag("ticket_priority", true);
    await fullReviewQueue({ priority: "p0" });
    await store.createJob("app", 3, { state: "implementing", implement_runs: 0, priority: "p1" });
    expect(await pickedIds(engine({ limits: { review_queue_cap: 1 } }))).toEqual(["app-2"]);
  });

  it("AC-16 review queue full: a p1 job aged to effective p0 does not start and is held by the review queue (plain pass)", async () => {
    setFlag("ticket_priority", true);
    await fullReviewQueue({ priority: "p1", runnable_since: minutesAgo(600) });
    expect(await pickedIds(engine({ limits: { review_queue_cap: 1 } }))).toEqual([]);
    expect((await job("app-2")).note).toBe("held: review queue full");
  });

  it("AC-16 review queue full: a p1 job aged to effective p0 gets queued_reason review_queue (factory_activity on)", async () => {
    setFlag("ticket_priority", true);
    setFlag("factory_activity", true);
    await fullReviewQueue({ priority: "p1", runnable_since: minutesAgo(600) });
    expect(await pickedIds(engine({ limits: { review_queue_cap: 1 } }))).toEqual([]);
    expect((await job("app-2")).queued_reason).toBe("review_queue");
  });

  bothPasses("AC-17 a p0-labelled first implement job does not start when max_concurrent is full", async () => {
    setFlag("ticket_priority", true);
    // The shipping job also fills review_queue_cap 1, which the p0 job skips.
    await store.createJob("app", 1, { state: "shipping" });
    await store.createJob("app", 2, { state: "implementing", implement_runs: 0, priority: "p0" });
    const limits = { max_concurrent: 1, review_queue_cap: 1 };
    const e = engine({ limits });
    markRunning(e, ["app-1"]);
    expect(await pickedIds(e)).toEqual([]);
    // With max_concurrent free, the same p0 job starts: only max_concurrent held it.
    expect(await pickedIds(engine({ limits }))).toEqual(["app-2"]);
  });

  bothPasses("AC-17 a p0-labelled job does not start when the monthly budget is reached", async () => {
    setFlag("ticket_priority", true);
    await store.createJob("app", 1, { state: "merged", cost_usd: 60 });
    await store.createJob("app", 2, { state: "shipping", priority: "p2" });
    await store.createJob("app", 3, { state: "grilling", priority: "p0" });
    expect(await pickedIds(engine({ maxJobs: 1, limits: { monthly_budget_usd: 50 } }))).toEqual(["app-2"]);
    // Under the budget, the same p0 job takes the one slot first: only the budget held it.
    expect(await pickedIds(engine({ maxJobs: 1, limits: { monthly_budget_usd: 100 } }))).toEqual(["app-3"]);
  });

  it("AC-18 one free slot, p0 codeplant-21 and p2 codeplant-19: codeplant-19 has queued_reason priority and its held event text names codeplant-21 (p0)", async () => {
    setFlag("ticket_priority", true);
    setFlag("factory_activity", true);
    await store.createJob("codeplant", 19, { state: "planning", priority: "p2" });
    await store.createJob("codeplant", 21, { state: "planning", priority: "p0" });
    expect(await pickedIds(engine({ maxJobs: 1, project: "codeplant" }))).toEqual(["codeplant-21"]);
    expect((await job("codeplant-19")).queued_reason).toBe("priority");
    const events = await held("codeplant-19");
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ reason: "priority", text: "waiting behind codeplant-21 (p0)", behind: "codeplant-21" });
  });

  it("AC-18 the project limit gives priority only behind a job of the same project", async () => {
    setFlag("ticket_priority", true);
    setFlag("factory_activity", true);
    await store.createJob("app", 1, { state: "planning", priority: "p2" });
    await store.createJob("app", 2, { state: "planning", priority: "p0" });
    expect(await pickedIds(engine({ limits: { max_concurrent: 1 } }))).toEqual(["app-2"]);
    expect((await job("app-1")).queued_reason).toBe("priority");
    expect((await held("app-1"))[0]!.data).toMatchObject({ text: "waiting behind app-2 (p0)", behind: "app-2" });
  });

  it("AC-18 a job of the same priority keeps global_limit", async () => {
    setFlag("ticket_priority", true);
    setFlag("factory_activity", true);
    await store.createJob("app", 1, { state: "planning", priority: "p2" });
    await store.createJob("app", 2, { state: "grilling", priority: "p2" });
    expect(await pickedIds(engine({ maxJobs: 1 }))).toEqual(["app-1"]);
    expect((await job("app-2")).queued_reason).toBe("global_limit");
  });

  it("AC-19 the global limit is full from runs of earlier ticks: the waiting job has queued_reason global_limit, not priority", async () => {
    setFlag("ticket_priority", true);
    setFlag("factory_activity", true);
    await store.createJob("app", 1, { state: "planning", priority: "p0" });
    await store.createJob("app", 2, { state: "planning", priority: "p2" });
    const e = engine({ maxJobs: 1 });
    // In the first tick the p0 job takes the slot, so the p2 job waits behind it.
    expect(await pickedIds(e)).toEqual(["app-1"]);
    expect((await job("app-2")).queued_reason).toBe("priority");
    // In the next tick the p0 job still runs from the earlier tick.
    markRunning(e, ["app-1"]);
    expect(await pickedIds(e)).toEqual([]);
    expect((await job("app-2")).queued_reason).toBe("global_limit");
  });

  it("AC-18 flag ticket_priority off: the same setup gives global_limit", async () => {
    setFlag("factory_activity", true);
    await store.createJob("codeplant", 19, { state: "planning", priority: "p2" });
    await store.createJob("codeplant", 21, { state: "planning", priority: "p0" });
    expect(await pickedIds(engine({ maxJobs: 1, project: "codeplant" }))).toEqual(["codeplant-19"]);
    expect((await job("codeplant-21")).queued_reason).toBe("global_limit");
  });
});
