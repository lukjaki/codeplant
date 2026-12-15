import { hostname } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type Config, parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { HeartbeatWriter } from "../src/heartbeat.js";
import { runFactory, startDashboard, startLocal } from "../src/local.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { Heartbeat, HeartbeatJob, JobStore } from "../src/store/types.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir, writeFiles } from "./helpers.js";

const POLL = 0.1;

interface Setup {
  config: Config;
  forge: FakeForge;
  store: SqliteStore;
  driver: ScriptedDriver;
  dashboardDir: string;
  /** Lets the blocked grill station finish. */
  release: () => void;
  engine: (cfg?: Config) => Engine;
}

/** A project with ticket #1 whose grill station blocks until `release()`. */
async function setup(opts: { block?: boolean } = {}): Promise<Setup> {
  const root = tempDir();
  const { origin, local } = await makeRepo(root, SAMPLE_REPO);
  const dashboardDir = join(root, "dashboard");
  writeFiles(dashboardDir, { "index.html": "<!doctype html><title>floor</title>" });
  const config = parseConfig({
    data_dir: join(root, "data"),
    poll_interval_seconds: POLL,
    server: { admins: [] },
    projects: [{ id: "app", repo: "o/r", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"] }],
  });
  let release = () => {};
  const blocked = new Promise<void>((r) => (release = r));
  const forge = new FakeForge("o/r", origin);
  forge.addTicket(1, "Do it", "body", "alice");
  const store = new SqliteStore(":memory:");
  const driver = new ScriptedDriver({ grill: () => (opts.block === false ? undefined : blocked) });
  return {
    config,
    forge,
    store,
    driver,
    dashboardDir,
    release: () => release(),
    engine: (cfg = config) => new Engine({ config: cfg, store, forge: () => forge, driver: () => driver }),
  };
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Wait well past 3 × the poll interval while grill runs, then check the heartbeat is fresh. */
async function expectFreshHeartbeat(s: Setup): Promise<void> {
  await until(() => s.driver.calls.includes("grill"));
  await wait(500);
  const readAt = Date.now();
  const beats = await s.store.listHeartbeats();
  expect(beats).toHaveLength(1);
  const hb = beats[0]!;
  expect(readAt - Date.parse(hb.written_at)).toBeLessThan(3 * POLL * 1000);
  expect(hb.poll_interval_seconds).toBe(POLL);
  expect(hb.host).toBe(hostname());
  expect(hb.pid).toBe(process.pid);
  const job = hb.jobs.find((j) => j.job_id === "app-1");
  expect(job?.station).toBe("grilling");
  expect(Date.parse(job!.started_at)).toBeLessThan(readAt);
}

describe("factory heartbeat", () => {
  it("AC-2 the engine lists a running station run with its station and start time", async () => {
    setFlag("factory_activity", true);
    const s = await setup();
    const engine = s.engine();
    const before = Date.now();
    const tick = engine.runUntilIdle();
    try {
      await until(() => engine.activeRuns().length > 0);
      const [run] = engine.activeRuns();
      expect(run?.job_id).toBe("app-1");
      expect(run?.station).toBe("grilling");
      expect(Date.parse(run!.started_at)).toBeGreaterThanOrEqual(before - 1000);
      expect(engine.lastTickAt).toBeNull();
    } finally {
      s.release();
      await tick;
    }
    expect(engine.activeRuns()).toEqual([]);
    expect(engine.lastTickAt).not.toBeNull();
  });

  it("AC-2 a writer writes at start, on its timer and after a tick, with host, pid and poll interval", async () => {
    setFlag("factory_activity", true);
    const writes: Heartbeat[] = [];
    const store = { writeHeartbeat: async (hb: Heartbeat) => void writes.push(hb) } as unknown as JobStore;
    const runs: HeartbeatJob[] = [{ job_id: "app-1", station: "grilling", started_at: "2026-12-15T10:00:00.000Z" }];
    const engine: { activeRuns: () => HeartbeatJob[]; lastTickAt: string | null; afterTick?: () => Promise<void> } = {
      activeRuns: () => runs,
      lastTickAt: null,
    };
    const writer = new HeartbeatWriter({ store, engine, pollIntervalSeconds: 0.05, host: "h1", pid: 42 });
    writer.start();
    try {
      await until(() => writes.length >= 1);
      expect(writes[0]).toMatchObject({ host: "h1", pid: 42, poll_interval_seconds: 0.05, last_tick_at: null, jobs: runs });
      await until(() => writes.length >= 3);
      engine.lastTickAt = "2026-12-15T10:00:01.000Z";
      const n = writes.length;
      await engine.afterTick?.();
      expect(writes.length).toBeGreaterThan(n);
      expect(writes.at(-1)?.last_tick_at).toBe("2026-12-15T10:00:01.000Z");
    } finally {
      await writer.stop();
    }
    expect(engine.afterTick).toBeUndefined();
    const n = writes.length;
    await wait(150);
    expect(writes.length).toBe(n);
  });

  it("a failed heartbeat write is logged and does not throw", async () => {
    setFlag("factory_activity", true);
    const logs: string[] = [];
    const store = { writeHeartbeat: async () => Promise.reject(new Error("db down")) } as unknown as JobStore;
    const writer = new HeartbeatWriter({ store, engine: { activeRuns: () => [], lastTickAt: null }, pollIntervalSeconds: 60, log: (m) => logs.push(m) });
    await expect(writer.beat()).resolves.toBeUndefined();
    expect(logs).toEqual(["heartbeat write failed: db down"]);
  });

  it("the writer writes nothing while factory_activity is off", async () => {
    const writes: Heartbeat[] = [];
    const store = { writeHeartbeat: async (hb: Heartbeat) => void writes.push(hb) } as unknown as JobStore;
    const engine: { activeRuns: () => HeartbeatJob[]; lastTickAt: string | null; afterTick?: () => Promise<void> } = { activeRuns: () => [], lastTickAt: null };
    const writer = new HeartbeatWriter({ store, engine, pollIntervalSeconds: 0.05 });
    writer.start();
    await wait(150);
    await writer.stop();
    expect(writes).toEqual([]);
    expect(engine.afterTick).toBeUndefined();
  });

  it("AC-2 serve keeps the heartbeat fresh during a station run longer than 3 × the poll interval", async () => {
    setFlag("factory_activity", true);
    const s = await setup();
    const server = new CodeplantServer({ config: s.config, store: s.store, engine: s.engine(), secrets: new EnvSecretProvider({}), heartbeat: true, dashboardDir: s.dashboardDir });
    try {
      await server.start(0, "127.0.0.1");
      await expectFreshHeartbeat(s);
    } finally {
      await server.close();
      s.release();
    }
  });

  it("AC-2 start keeps the heartbeat fresh during a station run longer than 3 × the poll interval", async () => {
    setFlag("factory_activity", true);
    const s = await setup();
    const h = await startLocal({
      config: { ...s.config, poll_interval_seconds: 3600 },
      port: "0",
      pollInterval: String(POLL),
      dashboardDir: s.dashboardDir,
      out: () => {},
      exit: () => {},
      build: async (cfg, onEvent) => ({ engine: new Engine({ config: cfg, store: s.store, forge: () => s.forge, driver: () => s.driver, onEvent }), store: s.store, secrets: new EnvSecretProvider({}) }),
    });
    try {
      await expectFreshHeartbeat(s);
    } finally {
      h.dispose();
      await h.server.close();
      s.release();
    }
  });

  it("AC-2 the run loop keeps the heartbeat fresh during a station run longer than 3 × the poll interval", async () => {
    setFlag("factory_activity", true);
    const s = await setup();
    let stopped = false;
    const loop = runFactory({
      config: s.config,
      engine: s.engine(),
      store: s.store,
      out: () => {},
      sleep: async (ms) => {
        if (stopped) throw new Error("stopped");
        await wait(ms);
      },
    }).catch(() => {});
    try {
      await expectFreshHeartbeat(s);
    } finally {
      stopped = true;
      s.release();
      await loop;
    }
  });

  it("AC-3 run --once ticks until idle and leaves the store without a heartbeat", async () => {
    setFlag("factory_activity", true);
    const s = await setup({ block: false });
    expect(await s.store.listHeartbeats()).toEqual([]);
    await runFactory({ config: s.config, engine: s.engine(), store: s.store, once: true });
    expect(s.driver.calls).toContain("grill");
    expect(await s.store.listHeartbeats()).toEqual([]);
  });

  it("AC-3 the dashboard builds its engine and leaves the store without a heartbeat", async () => {
    setFlag("factory_activity", true);
    const s = await setup({ block: false });
    expect(await s.store.listHeartbeats()).toEqual([]);
    let built = 0;
    const d = await startDashboard({
      config: structuredClone(s.config),
      port: 0,
      build: async (cfg) => {
        built++;
        return { engine: s.engine(cfg), store: s.store, secrets: new EnvSecretProvider({}) };
      },
    });
    try {
      await wait(300);
      expect(built).toBe(1);
      expect(s.driver.calls).toEqual([]);
      expect(await s.store.listHeartbeats()).toEqual([]);
    } finally {
      await d.close();
    }
  });
});
