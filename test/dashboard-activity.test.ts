import { hostname } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ACTIVITY_INTERVAL_MS,
  activityByJob,
  factoryLineText,
  floorBadges,
  jobActivityText,
  jobRunText,
  probeStatus,
  startActivityPolling,
} from "../dashboard/src/activity.js";
import type { ActivityStatus, FactoryStatus } from "../dashboard/src/types.js";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

const factory = (patch: Partial<FactoryStatus> = {}): FactoryStatus => ({
  running: true,
  last_tick_at: null,
  pid: 42,
  host: "box",
  poll_interval_seconds: 30,
  ...patch,
});

describe("dashboard factory activity", () => {
  it("AC-25 header factory line texts", () => {
    setFlag("factory_activity", true);
    const now = new Date(2026, 11, 16, 15, 0, 0);
    const tick = new Date(now.getTime() - 12_000).toISOString();
    expect(factoryLineText(factory({ last_tick_at: tick }), now)).toBe("factory running (last tick 12 s ago)");
    expect(factoryLineText(factory(), now)).toBe("factory running");
    const earlier = new Date(2026, 11, 16, 9, 5).toISOString();
    expect(factoryLineText(factory({ running: false, last_tick_at: earlier }), now)).toBe("factory not running since 09:05");
    const yesterday = new Date(2026, 11, 15, 23, 40).toISOString();
    expect(factoryLineText(factory({ running: false, last_tick_at: yesterday }), now)).toBe("factory not running since 2026-12-15 23:40");
    expect(factoryLineText(factory({ running: false, host: null, pid: null, poll_interval_seconds: null }), now)).toBe("factory has not run yet");
  });

  it("AC-25 activity and reason per job", () => {
    setFlag("factory_activity", true);
    const status: ActivityStatus = {
      factory: factory(),
      projects: [
        {
          project_id: "app",
          in_progress: [
            { id: "app-1", activity: "working", queued_reason: null, reason: null, working_seconds: 725 },
            { id: "app-2", activity: "queued", queued_reason: "review_queue", reason: "review queue full" },
            { id: "app-3", activity: "factory_not_running", queued_reason: null, reason: null },
            { id: "app-4" },
          ],
        },
      ],
    };
    const byJob = activityByJob(status);
    expect(jobActivityText(byJob.get("app-1")!)).toBe("working for 12m");
    expect(jobActivityText(byJob.get("app-2")!)).toBe("queued: review queue full");
    expect(jobActivityText(byJob.get("app-3")!)).toBe("factory not running");
    expect(byJob.has("app-4")).toBe(false);
  });

  it("AC-22 no run activity text for a job without activity", () => {
    setFlag("factory_activity", true);
    const status: ActivityStatus = {
      factory: factory(),
      projects: [{ project_id: "app", in_progress: [{ id: "app-1", station: "plan", activity: "working", working_seconds: 30 }] }],
    };
    const byJob = activityByJob(status);
    expect(jobRunText(byJob.get("app-1")!)).toBeNull();
    expect(floorBadges(byJob).size).toBe(0);
  });

  describe("against a running server", () => {
    let server: CodeplantServer;
    let store: SqliteStore;
    let base: string;

    async function start() {
      const root = tempDir();
      const config = parseConfig({
        data_dir: join(root, "data"),
        poll_interval_seconds: 3600,
        server: { admins: [] },
        projects: [{ id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"] }],
      });
      store = new SqliteStore(":memory:");
      const forge = new FakeForge();
      const driver = new ScriptedDriver({ grill: () => {} });
      const engine = new Engine({ config, store, forge: () => forge, driver: () => driver });
      engine.runUntilIdle = async () => 0;
      server = new CodeplantServer({ config, store, engine, secrets: new EnvSecretProvider({}), dashboardDir: join(root, "none") });
      const { port } = await server.start(0, "127.0.0.1");
      base = `http://127.0.0.1:${port}`;
    }

    const get = async (path: string): Promise<unknown> => {
      const res = await fetch(`${base}${path}`);
      if (!res.ok) throw new Error(`GET ${path}: ${res.status}`);
      return res.json();
    };

    afterEach(async () => {
      await server.stop();
    });

    it("AC-25 dashboard refreshes the activity every 10 seconds without a reload", async () => {
      setFlag("factory_activity", true);
      await start();
      const now = new Date().toISOString();
      await store.writeHeartbeat({ host: hostname(), pid: 4242, written_at: now, last_tick_at: null, poll_interval_seconds: 3600, jobs: [] });
      const job = await store.createJob("app", 7);
      await store.updateJob(job.id, { queued_reason: "review_queue" });

      const seen: ActivityStatus[] = [];
      let tick: (() => void) | null = null;
      let interval = 0;
      const stop = startActivityPolling({
        load: () => get("/api/status") as Promise<ActivityStatus>,
        onData: (s) => seen.push(s),
        every: (fn, ms) => {
          tick = fn;
          interval = ms;
          return () => {
            tick = null;
          };
        },
      });
      await expect.poll(() => seen.length).toBe(1);
      expect(interval).toBe(10_000);
      expect(ACTIVITY_INTERVAL_MS).toBe(10_000);
      expect(factoryLineText(seen[0]!.factory, new Date())).toBe("factory running");
      expect(jobActivityText(activityByJob(seen[0]!).get(job.id)!)).toBe("queued: review queue full");

      await store.updateJob(job.id, { queued_reason: "budget" });
      tick!();
      await expect.poll(() => seen.length).toBe(2);
      expect(jobActivityText(activityByJob(seen[1]!).get(job.id)!)).toBe("queued: monthly budget reached");
      stop();
      expect(tick).toBeNull();
    });

    const runActivity = (silentSeconds: number, stationSeconds: number, action: string) => {
      const now = Date.now();
      return {
        at: new Date(now - silentSeconds * 1000).toISOString(),
        action,
        message_count: 3,
        station_started_at: new Date(now - stationSeconds * 1000).toISOString(),
        verify_check: null,
      };
    };

    it("AC-22 job panel and operations list show station, time in station, last activity and latest action", async () => {
      setFlag("factory_activity", true);
      await start();
      const job = await store.createJob("app", 7);
      await store.updateJob(job.id, { state: "implementing", activity: runActivity(20, 240, "editing src/verify.ts") });

      const { status, activityOn } = await probeStatus(get);
      expect(activityOn).toBe(true);
      expect(status).toBeTruthy();
      const byJob = activityByJob((await get("/api/status")) as ActivityStatus);
      const a = byJob.get(job.id)!;
      expect(a.station).toBe("implementing");
      expect(a.last_action).toBe("editing src/verify.ts");
      expect(a.label).toBe("active");
      expect(jobRunText(a)).toBe("implementing · 4m in station · last activity 20s ago · editing src/verify.ts");
    });

    it("AC-23 floor view shows a quiet badge and a stalled badge", async () => {
      setFlag("factory_activity", true);
      await start();
      const quiet = await store.createJob("app", 7);
      await store.updateJob(quiet.id, { state: "implementing", activity: runActivity(11 * 60, 30 * 60, "running") });
      const stalled = await store.createJob("app", 8);
      await store.updateJob(stalled.id, { state: "planning", activity: runActivity(21 * 60, 40 * 60, "reading spec.md") });
      const active = await store.createJob("app", 9);
      await store.updateJob(active.id, { state: "grilling", activity: runActivity(5, 60, "running") });

      const badges = floorBadges(activityByJob((await get("/api/status")) as ActivityStatus));
      expect(badges.get(quiet.id)).toBe("quiet");
      expect(badges.get(stalled.id)).toBe("stalled");
      expect(badges.has(active.id)).toBe(false);
      expect(badges.size).toBe(2);
    });

    it("AC-23 no badges with factory_activity off", async () => {
      await start();
      const { activityOn } = await probeStatus(get);
      expect(activityOn).toBe(false);
    });

    it("AC-25 no activity polling with factory_activity off", async () => {
      await start();
      const { status, activityOn } = await probeStatus(get);
      expect(activityOn).toBe(false);
      expect(status).toEqual({ server: { restart_needed: false, start: null, current: null }, run: null });
    });
  });
});
