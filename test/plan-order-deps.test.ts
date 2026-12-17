import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { dependencyConflicts, moveTogether } from "../src/plan/order.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { Sessions } from "../src/server/auth.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { emptyPlan } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** Split parts b and c of one feature: c depends on b. Jobs x and y have no dependencies. */
const jobs = new Map<string, { depends_on: string[] }>([
  ["x", { depends_on: [] }],
  ["b", { depends_on: [] }],
  ["c", { depends_on: ["b"] }],
  ["y", { depends_on: [] }],
]);

describe("production plan order helpers (dependencies)", () => {
  it("AC-21 dependencyConflicts lists b and c when c is placed before b", () => {
    expect(dependencyConflicts(["x", "c", "y", "b"], jobs)).toEqual(["b", "c"]);
    expect(dependencyConflicts(["c", "b", "x", "y"], jobs)).toEqual(["b", "c"]);
  });

  it("AC-21 an order that keeps b before c has no conflicts", () => {
    expect(dependencyConflicts(["b", "x", "c", "y"], jobs)).toEqual([]);
    expect(dependencyConflicts(["c", "x", "y"], jobs)).toEqual([]);
  });

  it("AC-21 dependencyConflicts closes the list over a chain of dependencies", () => {
    const chain = new Map([...jobs, ["d", { depends_on: ["c"] }]]);
    expect(dependencyConflicts(["d", "x", "b", "c"], chain)).toEqual(["b", "c", "d"]);
  });

  it("AC-22 moveTogether puts b and c at the new place with b before c", () => {
    expect(moveTogether(["x", "c", "y", "b"], ["b", "c"], "x", jobs)).toEqual(["b", "c", "x", "y"]);
    expect(moveTogether(["x", "c", "y", "b"], ["c", "b"], "y", jobs)).toEqual(["x", "b", "c", "y"]);
    expect(moveTogether(["c", "b", "x", "y"], ["b", "c"], null, jobs)).toEqual(["x", "y", "b", "c"]);
  });

  it("AC-21 dependencyConflicts accepts the jobs as a list or a record", () => {
    const list = [...jobs].map(([id, j]) => ({ id, ...j }));
    const record = { x: {}, b: { depends_on: null }, c: { depends_on: ["b"] }, y: {} };
    expect(dependencyConflicts(["x", "c", "y", "b"], list)).toEqual(["b", "c"]);
    expect(dependencyConflicts(["x", "c", "y", "b"], record)).toEqual(["b", "c"]);
    expect(dependencyConflicts(["b", "c"], record)).toEqual([]);
  });

  it("AC-22 moveTogether accepts the jobs as a list or a record", () => {
    const list = [...jobs].map(([id, j]) => ({ id, ...j }));
    expect(moveTogether(["x", "c", "y", "b"], ["c", "b"], "x", list)).toEqual(["b", "c", "x", "y"]);
    expect(moveTogether(["x", "c", "y", "b"], ["c", "b"], "y", { c: { depends_on: ["b"] } })).toEqual(["x", "b", "c", "y"]);
  });
});

describe("production plan API (dependencies)", () => {
  let server: CodeplantServer;
  let store: SqliteStore;
  let base: string;
  const clock = new Date("2026-12-10T14:00:00Z");
  const sessions = new Sessions("ss");

  async function start(oauth: boolean) {
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      poll_interval_seconds: 3600,
      server: { admins: ["ada"], operators: { app: ["olivia"] }, ...(oauth ? { oauth: { provider: "github", client_id: "cid" } } : {}) },
      projects: [{ id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"], timezone: "UTC" }],
    });
    store = new SqliteStore(":memory:");
    const forge = new FakeForge();
    const engine = new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}), now: () => clock });
    engine.runUntilIdle = async () => 0;
    const secrets = new EnvSecretProvider(oauth ? { CODEPLANT_OAUTH_CLIENT_SECRET: "cs", CODEPLANT_SESSION_SECRET: "ss" } : {});
    server = new CodeplantServer({ config, store, engine, secrets, dashboardDir: join(root, "none") });
    const { port } = await server.start(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
    await store.createJob("app", 1, { id: "x", state: "implementing", implement_runs: 0 });
    await store.createJob("app", 2, { id: "b", state: "implementing", implement_runs: 0 });
    await store.createJob("app", 3, { id: "c", state: "implementing", implement_runs: 0, depends_on: ["b"] });
    await store.createJob("app", 4, { id: "y", state: "implementing", implement_runs: 0 });
    await store.savePlan({ ...emptyPlan("app"), order: ["x", "b", "y", "c"] });
  }
  afterEach(async () => {
    await server?.stop();
  });

  const post = (action: string, body: unknown, headers: Record<string, string> = {}) =>
    fetch(`${base}/api/projects/app/plan/${action}`, { method: "POST", body: JSON.stringify(body), headers });

  it("AC-21 POST /plan/order with c before b answers 409, lists b and c, and the saved order does not change", async () => {
    setFlag("production_plan", true);
    await start(false);
    const res = await post("order", { order: ["x", "c", "y", "b"] });
    expect(res.status).toBe(409);
    const body = (await res.json()) as { error: string; connected: string[] };
    expect(body.connected).toEqual(["b", "c"]);
    expect(body.error).toContain("b, c");
    expect((await store.getPlan("app")).order).toEqual(["x", "b", "y", "c"]);
  });

  it("AC-22 POST /plan/move with the connected items of the refusal moves b and c together to the new place, with b before c", async () => {
    setFlag("production_plan", true);
    await start(false);
    const refused = (await (await post("order", { order: ["x", "c", "y", "b"] })).json()) as { connected: string[] };
    const res = await post("move", { job_ids: refused.connected, before: "x" });
    expect(res.status).toBe(200);
    expect((await store.getPlan("app")).order).toEqual(["b", "c", "x", "y"]);
    expect((await store.listEvents("c")).find((e) => e.type === "plan")?.data).toMatchObject({ change: "move" });
    expect((await post("move", { job_ids: ["c", "b"], before: null })).status).toBe(200);
    expect((await store.getPlan("app")).order).toEqual(["x", "y", "b", "c"]);
  });

  it("AC-22 a viewer gets 403 from /plan/move and the order does not change", async () => {
    setFlag("production_plan", true);
    await start(true);
    const viewer = { cookie: `codeplant_session=${sessions.issue("victor", ["app"])}` };
    expect((await post("move", { job_ids: ["b", "c"], before: "x" }, viewer)).status).toBe(403);
    expect((await store.getPlan("app")).order).toEqual(["x", "b", "y", "c"]);
  });

  it("AC-22 POST /plan/move answers 404 with the flag off", async () => {
    await start(false);
    expect((await post("move", { job_ids: ["b", "c"], before: "x" })).status).toBe(404);
  });
});
