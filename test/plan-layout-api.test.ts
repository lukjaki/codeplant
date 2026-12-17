import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";
import { planMd } from "./plan-fixtures.js";

interface LayoutBody {
  bars: { job_id: string; state: string; start: string; end_low: string; end_high: string; moved: boolean }[];
  windows: { start: string; end: string }[];
  concurrency: { project_in_use: number; project_limit: number; global_in_use: number; global_limit: number };
}

/** The production plan layout endpoint (ticket #49, flag `production_plan`). */
describe("production plan layout API", () => {
  let server: CodeplantServer;
  let store: SqliteStore;
  let base: string;
  let clock = new Date("2026-12-10T22:30:00Z");

  async function start() {
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      poll_interval_seconds: 3600,
      max_concurrent_jobs: 3,
      projects: ["app", "other"].map((id) => ({ id, repo: `acme/${id}`, local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"], timezone: "UTC", limits: { max_concurrent: 1 } })),
    });
    store = new SqliteStore(":memory:");
    const engine = new Engine({ config, store, forge: () => new FakeForge(), driver: () => new ScriptedDriver({}), now: () => clock });
    engine.runUntilIdle = async () => 0;
    server = new CodeplantServer({ config, store, engine, secrets: new EnvSecretProvider({}), dashboardDir: join(root, "none") });
    const { port } = await server.start(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
    // app-1 runs since 22:00 with no plan (1h to 3h); app-2 and app-3 have one plan step each (20 to 60 minutes).
    const running = await store.createJob("app", 1, { state: "verifying", implement_runs: 1 });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-12-10T22:00:00Z"));
    await store.appendEvent(running.id, "state", { from: "awaiting_plan_approval", to: "implementing" });
    vi.useRealTimers();
    for (const n of [2, 3]) {
      const job = await store.createJob("app", n, { state: "awaiting_plan_approval" });
      writeFileSync(join(engine.ctx.jobDir(job), "plan.md"), planMd(1));
    }
    await store.createJob("other", 1, { state: "implementing" });
  }
  afterEach(async () => {
    vi.useRealTimers();
    await server?.stop();
  });

  const post = (action: string, body: unknown) => fetch(`${base}/api/projects/app/plan/${action}`, { method: "POST", body: JSON.stringify(body) });
  const layout = async () => {
    const res = await fetch(`${base}/api/projects/app/plan/layout`);
    expect(res.status).toBe(200);
    return (await res.json()) as LayoutBody;
  };
  const movedBars = (l: LayoutBody) => l.bars.filter((b) => b.moved).map((b) => b.job_id);

  /** Order the jobs at 22:30, then let app-1 run past its estimate until 04:30. */
  async function overrun() {
    clock = new Date("2026-12-10T22:30:00Z");
    await start();
    expect((await post("window", { window: { start: "22:00", end: "06:00" } })).status).toBe(200);
    await store.savePlan({ ...(await store.getPlan("app")), order: ["app-1", "app-2", "app-3"] });
    const first = await layout();
    expect(first.bars.map((b) => b.start)).toEqual(["2026-12-10T22:00:00.000Z", "2026-12-11T01:00:00.000Z", "2026-12-11T02:00:00.000Z"]);
    expect(movedBars(first)).toEqual([]);
    clock = new Date("2026-12-11T04:30:00Z");
  }

  it("AC-26 the layout endpoint marks a bar as moved after a running job passes its estimate, and saves the mark", async () => {
    setFlag("production_plan", true);
    await overrun();
    const later = await layout();
    expect(later.bars.map((b) => [b.job_id, b.start, b.moved])).toEqual([
      ["app-1", "2026-12-10T22:00:00.000Z", false],
      ["app-2", "2026-12-11T04:30:00.000Z", false],
      ["app-3", "2026-12-11T22:00:00.000Z", true],
    ]);
    expect((await store.getPlan("app")).moved).toEqual(["app-3"]);
  });

  it("AC-28 the layout endpoint answers 404 with production_plan off", async () => {
    await start();
    expect((await fetch(`${base}/api/projects/app/plan/layout`)).status).toBe(404);
  });

  it("AC-28 the layout endpoint returns the concurrency slots in use and both limits", async () => {
    setFlag("production_plan", true);
    await start();
    const l = await layout();
    expect(l.concurrency).toEqual({ project_in_use: 1, project_limit: 1, global_in_use: 2, global_limit: 3 });
    expect(l.bars).toEqual([]);
  });

  it("AC-27 a POST to plan/order clears the moved mark and the next layout has no moved bars", async () => {
    setFlag("production_plan", true);
    await overrun();
    expect(movedBars(await layout())).toEqual(["app-3"]);
    expect((await post("order", { order: ["app-1", "app-3", "app-2"] })).status).toBe(200);
    expect((await store.getPlan("app")).moved).toEqual([]);
    const after = await layout();
    expect(movedBars(after)).toEqual([]);
    expect((await store.getPlan("app")).moved).toEqual([]);
  });

  it("AC-27 a POST to plan/pin and plan/window also clear the moved mark", async () => {
    setFlag("production_plan", true);
    await overrun();
    expect(movedBars(await layout())).toEqual(["app-3"]);
    expect((await post("pin", { job_id: "app-2", at: "2026-12-11T23:00:00Z" })).status).toBe(200);
    expect((await store.getPlan("app")).moved).toEqual([]);
    expect(movedBars(await layout())).toEqual([]);
    clock = new Date("2026-12-11T05:00:00Z");
    await store.savePlan({ ...(await store.getPlan("app")), moved: ["app-3"], baseline: { "app-3": "2026-12-01T22:00:00.000Z" } });
    expect(movedBars(await layout())).toEqual(["app-3"]);
    expect((await post("window", { window: { start: "21:00", end: "07:00" } })).status).toBe(200);
    expect((await store.getPlan("app")).moved).toEqual([]);
    expect(movedBars(await layout())).toEqual([]);
  });
});
