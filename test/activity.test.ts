import { mkdirSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { ActivityTracker } from "../src/engine/activity.js";
import { Ctx } from "../src/engine/ctx.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { type JobActivity, type JobPatch, type JobStore, newJob } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

describe("job activity field", () => {
  it("AC-10 newJob() returns a job with activity null", () => {
    setFlag("factory_activity", true);
    const job = newJob("app", 1, "2026-01-01T00:00:00.000Z");
    expect(job).toHaveProperty("activity", null);
  });

  it("with the flag off, newJob() has no activity key", () => {
    const job = newJob("app", 1, "2026-01-01T00:00:00.000Z");
    expect(Object.hasOwn(job, "activity")).toBe(false);
  });
});

describe("ActivityTracker", () => {
  function tracker() {
    let now = Date.parse("2026-01-01T00:00:00.000Z");
    const writes: JobActivity[] = [];
    const t = new ActivityTracker({
      station: "implement",
      now: () => now,
      write: async (a) => void writes.push(a),
    });
    return { t, writes, advance: (ms: number) => (now += ms), at: () => new Date(now).toISOString() };
  }

  it("with a fake clock writes again only after 15 seconds pass", async () => {
    const { t, writes, advance, at } = tracker();
    await t.start();
    expect(writes).toHaveLength(1);
    expect(writes[0]).toMatchObject({ message_count: 0, action: "starting implement", verify_check: null });
    advance(14_999);
    t.record({ at: at(), action: "running" });
    await t.finish().then(() => writes.pop()); // drop the final write to look at interval writes only
    expect(writes).toHaveLength(1);

    const { t: t2, writes: w2, advance: adv2, at: at2 } = tracker();
    await t2.start();
    adv2(10_000);
    t2.record({ at: at2(), action: "a" });
    adv2(5_000);
    t2.record({ at: at2(), action: "b" });
    adv2(1_000);
    t2.record({ at: at2(), action: "c" });
    await new Promise((r) => setImmediate(r));
    expect(w2).toHaveLength(2);
    // The write triggered by "b" stores the newest in-memory activity when it runs.
    expect(w2[1]!.message_count).toBeGreaterThanOrEqual(2);
  });

  it("AC-9 ActivityTracker.check writes verify_check, the check start time and an action that names the check", async () => {
    const { t, writes, advance, at } = tracker();
    await t.start();
    advance(2_000);
    t.record({ at: at(), action: "running" });
    advance(1_000);
    const started = at();
    await t.check("basics.test");
    expect(writes.at(-1)).toMatchObject({ verify_check: "basics.test", at: started, action: "checking basics.test" });
    expect(t.current()).toMatchObject({ verify_check: "basics.test", at: started });
  });

  it("finish() writes the final message_count and last action", async () => {
    const { t, writes, advance, at } = tracker();
    await t.start();
    for (let i = 1; i <= 5; i++) {
      advance(100);
      t.record({ at: at(), action: `step ${i}` });
    }
    const final = await t.finish();
    expect(final).toMatchObject({ message_count: 5, action: "step 5" });
    expect(writes.at(-1)).toEqual(final);
    expect(writes.at(-1)!.at).toBe(at());
  });
});

describe("Ctx.runAgent activity", () => {
  let root: string;
  let store: JobStore;
  let activityWrites: JobPatch[];
  let dir: string;

  beforeEach(() => {
    root = tempDir();
    dir = join(root, "ws");
    mkdirSync(join(dir, ".codeplant", "in"), { recursive: true });
    const inner = new SqliteStore(":memory:");
    activityWrites = [];
    // Counts the updateJob calls that write the activity field.
    store = new Proxy(inner, {
      get(target, prop, receiver) {
        if (prop === "updateJob") {
          return (id: string, patch: JobPatch) => {
            if ("activity" in patch) activityWrites.push(patch);
            return target.updateJob(id, patch);
          };
        }
        const v = Reflect.get(target, prop, receiver) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(target) : v;
      },
    });
  });

  function ctx(driver: ScriptedDriver) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [{ id: "app", forge: "github", repo: "acme/app", local_path: join(root, "local"), trigger_allowlist: ["alice"], approvers: ["alice"] }],
    });
    return new Ctx({ config, store, forge: () => new FakeForge(), driver: () => driver });
  }

  const hundredLines = () =>
    new ScriptedDriver({
      implement: async ({ emit }) => {
        for (let i = 1; i <= 100; i++) emit(i === 100 ? "editing src/math.mjs" : "running");
      },
    });

  it("AC-11 a driver that emits 100 lines within 5 seconds causes at most two activity writes and the stored message_count is 100", async () => {
    setFlag("factory_activity", true);
    const job = await store.createJob("app", 1, { state: "implementing" });
    const started = Date.now();
    await ctx(hundredLines()).runAgent(job, "implement", dir, "brief", { readOnly: false });
    expect(Date.now() - started).toBeLessThan(5_000);
    expect(activityWrites.length).toBeLessThanOrEqual(2);
    const stored = (await store.getJob(job.id))!.activity;
    expect(stored).toMatchObject({ message_count: 100, action: "editing src/math.mjs", verify_check: null });
  });

  it("AC-12 a station run appends exactly one activity event with message_count and last_action and no event per agent message", async () => {
    setFlag("factory_activity", true);
    const job = await store.createJob("app", 1, { state: "implementing" });
    await ctx(hundredLines()).runAgent(job, "implement", dir, "brief", { readOnly: false });
    const events = await store.listEvents(job.id);
    const activity = events.filter((e) => e.type === "activity");
    expect(activity).toHaveLength(1);
    expect(activity[0]!.data).toEqual({ station: "implement", message_count: 100, last_action: "editing src/math.mjs" });
    expect(events.length).toBeLessThan(10);
  });

  it("the Ctx keeps the live tracker per job id while the station runs", async () => {
    setFlag("factory_activity", true);
    const job = await store.createJob("app", 1, { state: "implementing" });
    let live: JobActivity | undefined;
    const c: Ctx = ctx(
      new ScriptedDriver({
        implement: ({ emit }) => {
          emit("running pnpm test");
          live = c.activity.get(job.id)?.current();
        },
      }),
    );
    await c.runAgent(job, "implement", dir, "brief", { readOnly: false });
    expect(live).toMatchObject({ message_count: 1, action: "running pnpm test" });
    expect(c.activity.has(job.id)).toBe(false);
  });

  it("with the flag off, a station run appends no activity event and writes no activity field", async () => {
    const job = await store.createJob("app", 1, { state: "implementing" });
    let hadCallback = true;
    const driver = new ScriptedDriver({ implement: ({ emit }) => emit("running") });
    const run = driver.run.bind(driver);
    driver.run = (req) => {
      hadCallback = req.onActivity !== undefined;
      return run(req);
    };
    await ctx(driver).runAgent(job, "implement", dir, "brief", { readOnly: false });
    expect(hadCallback).toBe(false);
    expect(activityWrites).toHaveLength(0);
    expect((await store.listEvents(job.id)).some((e) => e.type === "activity")).toBe(false);
    expect(Object.hasOwn((await store.getJob(job.id))!, "activity")).toBe(false);
  });
});
