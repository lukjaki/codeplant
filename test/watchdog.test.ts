import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { activityLabel } from "../src/status.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

const ROUND = `---
contract: codeplant/0.1
round: 1
questions:
  - id: Q1
    title: Number types
    body: Should multiply accept floats?
    recommended: Accept any number.
---
`;

const MIN = 60_000;
const T0 = Date.parse("2026-01-01T09:00:00.000Z");

describe("stall watchdog", () => {
  let forge: FakeForge;
  let store: JobStore;
  let root: string;
  let local: string;
  let release: () => void;
  let gate: Promise<void>;
  let started: number;
  let finished: number;

  beforeEach(async () => {
    root = tempDir();
    const repo = await makeRepo(root, SAMPLE_REPO);
    local = repo.local;
    forge = new FakeForge("acme/app", repo.origin);
    store = new SqliteStore(":memory:");
    gate = new Promise<void>((r) => (release = r));
    started = 0;
    finished = 0;
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(T0);
  });

  afterEach(() => vi.useRealTimers());

  /** An engine whose grill station waits on the gate, then writes a round. */
  function engine(limits: Record<string, unknown> = {}) {
    const driver = new ScriptedDriver({
      grill: async (ctx) => {
        started++;
        await gate;
        ctx.write(".codeplant/out/round.md", ROUND);
        finished++;
      },
    });
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [
        { id: "app", forge: "github", repo: "acme/app", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"], holdout: { enabled: false }, limits },
      ],
    });
    return new Engine({ config, store, forge: () => forge, driver: () => driver });
  }

  /** Start a tick and wait until the grill run is in progress. Wrap the tick so `await` does not wait for it. */
  async function startRun(e: Engine): Promise<{ tick: Promise<number> }> {
    forge.addTicket(1, "Add multiply", "Please add multiply(a, b).", "alice");
    const tick = e.tick();
    let failed: unknown;
    let done = false;
    tick.then(
      () => (done = true),
      (err: unknown) => {
        done = true;
        failed = err;
      },
    );
    while (started === 0) {
      if (done) throw new Error(`the tick ended before the grill run started: ${String(failed ?? "no run")}`);
      await new Promise((r) => setTimeout(r, 20));
    }
    return { tick };
  }

  const stallComments = () => forge.commentsOn(1).filter((c) => c.body.includes("no activity for"));
  const stalledEvents = async () => (await store.listEvents("app-1")).filter((ev) => ev.type === "stalled");
  const at = (ms: number) => vi.setSystemTime(T0 + ms);

  it("AC-16 with the flag on and stall_minutes 20, 21 minutes of silence posts one stall comment and records one stalled event, and the run is not killed", async () => {
    setFlag("factory_activity", true);
    const e = engine({ stall_minutes: 20 });
    const { tick } = await startRun(e);
    e.ctx.activity.get("app-1")!.record({ at: new Date().toISOString(), action: "editing src/verify.ts" });

    at(19 * MIN);
    await e.checkStalls();
    expect(stallComments()).toHaveLength(0);

    at(21 * MIN);
    await e.checkStalls();
    const comments = stallComments();
    expect(comments).toHaveLength(1);
    expect(comments[0]!.body).toContain("The grilling station has had no activity for 21 minutes.");
    expect(comments[0]!.body).toContain("Last action: editing src/verify.ts.");
    expect(comments[0]!.body.trimEnd().endsWith("<!-- codeplant -->")).toBe(true);
    const events = await stalledEvents();
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ state: "grilling", minutes: 21, last_action: "editing src/verify.ts" });

    // Not killed: the agent run is still in progress and the job state is unchanged.
    expect(finished).toBe(0);
    expect((await store.getJob("app-1"))!.state).toBe("grilling");
    release();
    await tick;
    expect(finished).toBe(1);
    expect((await store.listEvents("app-1")).some((ev) => ev.type === "error")).toBe(false);
  });

  it("AC-16 with the flag on, tick() runs the stall check every minute while a station run is in progress", async () => {
    setFlag("factory_activity", true);
    const e = engine({ stall_minutes: 20 });
    vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
    vi.setSystemTime(T0);
    const { tick } = await startRun(e);
    at(21 * MIN);
    vi.advanceTimersByTime(MIN);
    while (!stallComments().length) await new Promise((r) => setTimeout(r, 10));
    expect(stallComments()).toHaveLength(1);
    release();
    await tick;
    expect(vi.getTimerCount()).toBe(0);
  });

  it("AC-16 with the flag on, tick() posts the stall comment within seconds of the limit, without a direct stall check", async () => {
    setFlag("factory_activity", true);
    const e = engine({ stall_minutes: 20 });
    const { tick } = await startRun(e);
    at(21 * MIN);
    const deadline = performance.now() + 5_000;
    while (!stallComments().length && performance.now() < deadline) await new Promise((r) => setTimeout(r, 20));
    expect(stallComments()).toHaveLength(1);
    expect(await stalledEvents()).toHaveLength(1);
    release();
    await tick;
    expect(finished).toBe(1);
  });

  it("AC-17 a second watchdog run, or new activity followed by silence again, posts no second stall comment in the same station run", async () => {
    setFlag("factory_activity", true);
    const e = engine({ stall_minutes: 20 });
    const { tick } = await startRun(e);
    at(21 * MIN);
    await e.checkStalls();
    expect(stallComments()).toHaveLength(1);

    at(22 * MIN);
    await e.checkStalls();
    e.ctx.activity.get("app-1")!.record({ at: new Date().toISOString(), action: "running pnpm test" });
    at(45 * MIN);
    await e.checkStalls();
    expect(stallComments()).toHaveLength(1);
    expect(await stalledEvents()).toHaveLength(1);
    release();
    await tick;
  });

  it("AC-18 a 60-minute run with activity every 5 minutes gets no stall comment, no stalled event and never the stalled label in status", async () => {
    setFlag("factory_activity", true);
    const e = engine({ stall_minutes: 20 });
    const limits = e.ctx.project("app").limits;
    const { tick } = await startRun(e);
    const tracker = e.ctx.activity.get("app-1")!;
    for (let m = 1; m <= 60; m++) {
      at(m * MIN);
      if (m % 5 === 0) tracker.record({ at: new Date().toISOString(), action: `step ${m}` });
      await e.checkStalls();
      const stored = (await store.getJob("app-1"))!.activity!;
      expect(activityLabel(stored, limits, new Date())).not.toBe("stalled");
    }
    expect(stallComments()).toHaveLength(0);
    expect(await stalledEvents()).toHaveLength(0);
    release();
    await tick;
  });

  it("AC-19 with the flag off and no stall_minutes, a station silent for 30 minutes gets no stalled event and no comment", async () => {
    const e = engine();
    const { tick } = await startRun(e);
    at(30 * MIN);
    await e.checkStalls();
    expect(await stalledEvents()).toHaveLength(0);
    expect(stallComments()).toHaveLength(0);
    // The wall-time rule with the default of 120 minutes still applies.
    at(121 * MIN);
    await e.checkStalls();
    expect(await stalledEvents()).toHaveLength(1);
    expect(stallComments()).toHaveLength(0);
    release();
    await tick;
  });
});
