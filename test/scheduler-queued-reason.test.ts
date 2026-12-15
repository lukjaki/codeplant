import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** Scheduler reasons for held jobs (ticket #34, flag `factory_activity`). */
describe("scheduler queued reasons", () => {
  let store: JobStore;
  let root: string;

  beforeEach(() => {
    root = tempDir();
    store = new SqliteStore(":memory:");
  });

  function engine(opts: { maxJobs?: number; projects?: string[]; limits?: Record<string, unknown> } = {}) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      max_concurrent_jobs: opts.maxJobs ?? 10,
      projects: (opts.projects ?? ["app"]).map((id) => ({
        id,
        repo: `acme/${id}`,
        local_path: join(root, id),
        trigger_allowlist: ["alice"],
        approvers: ["alice"],
        limits: opts.limits ?? {},
      })),
    });
    const forge = new FakeForge("acme/app", join(root, "origin"));
    return new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}) });
  }

  const job = async (id: string) => (await store.getJob(id))!;
  const held = async (id: string) => (await store.listEvents(id)).filter((e) => e.type === "held");

  /** AC-8 setup: one change request waits in review, one new job wants to implement. */
  async function fullReviewQueue() {
    await store.createJob("app", 1, { state: "in_review", implement_runs: 1 });
    await store.createJob("app", 2, { state: "implementing", implement_runs: 0 });
    return engine({ limits: { review_queue_cap: 1 } });
  }

  it("AC-4 a job with an unmerged dependency gets queued_reason dependency and its note does not change", async () => {
    setFlag("factory_activity", true);
    await store.createJob("app", 1, { state: "implementing", implement_runs: 1 });
    await store.createJob("app", 2, { state: "planning", depends_on: ["app-1"], note: "split part 2" });
    await store.createJob("app", 3, { state: "grilling" });
    const picked = (await engine().runnable()).map((j) => j.id).sort();
    expect(picked).toEqual(["app-1", "app-3"]);
    const b = await job("app-2");
    expect(b.queued_reason).toBe("dependency");
    expect(b.note).toBe("split part 2");
    const events = await held("app-2");
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ reason: "dependency", depends_on: "app-1", text: "waiting for app-1 to merge" });
  });

  it("AC-5 max_concurrent_jobs 1 starts one job and marks the other two global_limit", async () => {
    setFlag("factory_activity", true);
    const e = engine({ maxJobs: 1, projects: ["a", "b", "c"] });
    for (const p of ["a", "b", "c"]) await store.createJob(p, 1, { state: "planning" });
    const picked = await e.runnable();
    expect(picked).toHaveLength(1);
    const others = (await store.listJobs()).filter((j) => j.id !== picked[0]!.id);
    expect(others.map((j) => j.queued_reason)).toEqual(["global_limit", "global_limit"]);
    expect((await job(picked[0]!.id)).queued_reason).toBeNull();
  });

  it("AC-6 limits.max_concurrent 1 starts one job and marks the other project_limit", async () => {
    setFlag("factory_activity", true);
    const e = engine({ maxJobs: 10, limits: { max_concurrent: 1 } });
    await store.createJob("app", 1, { state: "planning" });
    await store.createJob("app", 2, { state: "planning" });
    const picked = await e.runnable();
    expect(picked.map((j) => j.id)).toEqual(["app-1"]);
    expect((await job("app-2")).queued_reason).toBe("project_limit");
  });

  it("AC-7 a reached monthly budget holds a new grilling job with queued_reason budget and no held note", async () => {
    setFlag("factory_activity", true);
    await store.createJob("app", 1, { state: "merged", cost_usd: 60 });
    await store.createJob("app", 2, { state: "grilling" });
    const picked = await engine({ limits: { monthly_budget_usd: 50 } }).runnable();
    expect(picked).toEqual([]);
    const j = await job("app-2");
    expect(j.queued_reason).toBe("budget");
    expect(j.note ?? "").not.toContain("held");
    expect((await held("app-2"))[0]!.data).toMatchObject({ reason: "budget", spent: 60, budget: 50 });
  });

  it("AC-8 a full review queue holds a new implementing job with queued_reason review_queue and no held note", async () => {
    setFlag("factory_activity", true);
    const picked = await (await fullReviewQueue()).runnable();
    expect(picked).toEqual([]);
    const j = await job("app-2");
    expect(j.queued_reason).toBe("review_queue");
    expect(j.note ?? "").not.toContain("held");
    expect((await held("app-2"))[0]!.data).toMatchObject({ reason: "review_queue", in_flight: 1 });
  });

  it("AC-9 three ticks with the same reason append exactly one held event", async () => {
    setFlag("factory_activity", true);
    const e = await fullReviewQueue();
    for (let i = 0; i < 3; i++) await e.runnable();
    const events = await held("app-2");
    expect(events).toHaveLength(1);
    expect(events[0]!.data.reason).toBe("review_queue");
  });

  it("AC-10 a job that starts after its block is removed has queued_reason null and no new held event", async () => {
    setFlag("factory_activity", true);
    const e = await fullReviewQueue();
    await e.runnable();
    // The block is recorded first, so the null below proves the scheduler cleared it.
    expect((await job("app-2")).queued_reason).toBe("review_queue");
    expect(await held("app-2")).toHaveLength(1);
    const before = (await store.listEvents("app-2")).length;
    await store.updateJob("app-1", { state: "merged" });
    const picked = await e.runnable();
    expect(picked.map((j) => j.id)).toEqual(["app-2"]);
    expect((await job("app-2")).queued_reason).toBeNull();
    expect(await store.listEvents("app-2")).toHaveLength(before);
  });

  it("with factory_activity off the scheduler writes no queued_reason and keeps the held note", async () => {
    const picked = await (await fullReviewQueue()).runnable();
    expect(picked).toEqual([]);
    const j = await job("app-2");
    expect(j.queued_reason ?? null).toBeNull();
    expect(j.note).toBe("held: review queue full");
  });
});
