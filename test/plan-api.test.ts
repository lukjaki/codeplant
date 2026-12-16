import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { Sessions } from "../src/server/auth.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { emptyPlan } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** The production plan API (ticket #49, flag `production_plan`). */
describe("production plan API", () => {
  let server: CodeplantServer;
  let store: SqliteStore;
  let base: string;
  const clock = new Date("2026-12-10T14:00:00Z");
  const sessions = new Sessions("ss");
  const as = (login: string, projects: string[]) => ({ cookie: `codeplant_session=${sessions.issue(login, projects)}` });

  async function start(oauth: boolean) {
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      poll_interval_seconds: 3600,
      server: { admins: ["ada"], operators: { app: ["olivia"], other: ["oscar"] }, ...(oauth ? { oauth: { provider: "github", client_id: "cid" } } : {}) },
      projects: ["app", "other"].map((id) => ({ id, repo: `acme/${id}`, local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"], timezone: "UTC" })),
    });
    store = new SqliteStore(":memory:");
    const forge = new FakeForge();
    const engine = new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}), now: () => clock });
    engine.runUntilIdle = async () => 0;
    const secrets = new EnvSecretProvider(oauth ? { CODEPLANT_OAUTH_CLIENT_SECRET: "cs", CODEPLANT_SESSION_SECRET: "ss" } : {});
    server = new CodeplantServer({ config, store, engine, secrets, dashboardDir: join(root, "none") });
    const { port } = await server.start(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
    await store.createJob("app", 1, { state: "implementing", implement_runs: 0 });
    await store.createJob("app", 2, { state: "implementing", implement_runs: 0 });
    await store.createJob("app", 3, { state: "verifying", implement_runs: 1 });
  }
  afterEach(async () => {
    await server?.stop();
  });

  const post = (action: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/projects/app/plan/${action}`, { method: "POST", body: JSON.stringify(body), headers });

  it("AC-1 the plan endpoints answer 404 with the flag off", async () => {
    await start(false);
    expect((await fetch(`${base}/api/projects/app/plan`)).status).toBe(404);
    expect((await post("order", { order: ["app-2", "app-1"] })).status).toBe(404);
    expect((await post("start-now", {})).status).toBe(404);
  });

  it("AC-16 POST start-now at 14:00 opens the window until 06:00", async () => {
    setFlag("production_plan", true);
    await start(false);
    expect((await post("window", { window: { start: "22:00", end: "06:00" } })).status).toBe(200);
    const res = await post("start-now", {});
    expect(res.status).toBe(200);
    const body = (await res.json()) as { plan: { override: unknown }; window_state: { open: boolean } };
    expect(body.plan.override).toEqual({ start: "2026-12-10T14:00:00.000Z", end: "2026-12-11T06:00:00.000Z" });
    expect(body.window_state.open).toBe(true);
  });

  it("AC-17 POST extend accepts 08:00 and answers 400 for more than 24 hours and for a time before 06:00", async () => {
    setFlag("production_plan", true);
    await start(false);
    await post("window", { window: { start: "22:00", end: "06:00" } });
    expect((await post("extend", { end: "2026-12-11T23:00:00Z" })).status).toBe(400);
    expect((await post("extend", { end: "05:00" })).status).toBe(400);
    const ok = await post("extend", { end: "08:00" });
    expect(ok.status).toBe(200);
    expect((await store.getPlan("app")).override).toEqual({ start: "2026-12-10T22:00:00.000Z", end: "2026-12-11T08:00:00.000Z" });
  });

  it("AC-18 a viewer and an operator of another project get 403 on every plan-changing endpoint and the plan does not change", async () => {
    setFlag("production_plan", true);
    await start(true);
    const before = { ...emptyPlan("app"), order: ["app-1", "app-2"] };
    await store.savePlan(before);
    for (const who of [as("victor", ["app"]), as("oscar", ["app", "other"])]) {
      for (const [action, body] of [
        ["order", { order: ["app-2", "app-1"] }],
        ["pin", { job_id: "app-1", at: "2026-12-11T02:00:00Z" }],
        ["window", { window: { start: "22:00", end: "06:00" } }],
        ["start-now", {}],
        ["extend", { end: "08:00" }],
      ] as const) {
        expect((await post(action, body, who)).status).toBe(403);
      }
    }
    expect(await store.getPlan("app")).toEqual(before);
  });

  it("AC-19 an operator, an admin and the local user change the order, and a plan event has the user's login", async () => {
    setFlag("production_plan", true);
    await start(true);
    expect((await post("order", { order: ["app-2", "app-1"] }, as("olivia", ["app"]))).status).toBe(200);
    expect((await store.getPlan("app")).order).toEqual(["app-2", "app-1"]);
    expect((await store.listEvents("app-1")).find((e) => e.type === "plan")?.data).toMatchObject({ author: "olivia", change: "order" });
    expect((await post("order", { order: ["app-1", "app-2"] }, as("ada", ["app"]))).status).toBe(200);
    expect((await store.listEvents("app-2")).filter((e) => e.type === "plan").at(-1)?.data).toMatchObject({ author: "ada" });
    await server.stop();
    await start(false);
    expect((await post("order", { order: ["app-2", "app-1"] })).status).toBe(200);
    expect((await store.listEvents("app-1")).find((e) => e.type === "plan")?.data).toMatchObject({ author: "local" });
  });

  it("AC-20 moving or pinning a job past its first implement run answers 409 and the order does not change", async () => {
    setFlag("production_plan", true);
    await start(false);
    await store.savePlan({ ...emptyPlan("app"), order: ["app-3", "app-1", "app-2"] });
    expect((await post("order", { order: ["app-1", "app-3", "app-2"] })).status).toBe(409);
    expect((await post("pin", { job_id: "app-3", at: "2026-12-11T02:00:00Z" })).status).toBe(409);
    expect(await store.getPlan("app")).toEqual({ ...emptyPlan("app"), order: ["app-3", "app-1", "app-2"] });
    expect((await post("order", { order: ["app-3", "app-2", "app-1"] })).status).toBe(200);
  });

  it("AC-20 moving a job that has not started past a started job answers 200", async () => {
    setFlag("production_plan", true);
    await start(false);
    await store.savePlan({ ...emptyPlan("app"), order: ["app-1", "app-3", "app-2"] });
    expect((await post("order", { order: ["app-2", "app-1", "app-3"] })).status).toBe(200);
    expect((await store.getPlan("app")).order).toEqual(["app-2", "app-1", "app-3"]);
    expect((await post("order", { order: ["app-1", "app-2", "app-3"] })).status).toBe(200);
    expect((await post("order", { order: ["app-1", "app-2"] })).status).toBe(409);
    expect((await store.getPlan("app")).order).toEqual(["app-1", "app-2", "app-3"]);
  });

  it("AC-20 the pins path also refuses to pin a job past its first implement run with 409", async () => {
    setFlag("production_plan", true);
    await start(false);
    await store.savePlan({ ...emptyPlan("app"), order: ["app-3", "app-1", "app-2"] });
    expect((await post("pins", { job_id: "app-3", at: "2026-12-11T02:00:00Z" })).status).toBe(409);
    expect((await post("pins", { job_id: "app-1", at: "2026-12-11T02:00:00Z" })).status).toBe(200);
    expect((await store.getPlan("app")).pins).toEqual({ "app-1": "2026-12-11T02:00:00.000Z" });
  });
});
