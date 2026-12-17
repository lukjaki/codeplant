import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { parseConfig, type Project } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { emptyPlan } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** The production plan backlog API (ticket #49, flag `production_plan`). */
describe("production plan backlog API", () => {
  let server: CodeplantServer;
  let store: SqliteStore;
  let forge: FakeForge;
  let engine: Engine;
  let project: Project;
  let base: string;
  const clock = new Date("2026-12-10T14:00:00Z");

  async function start() {
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      poll_interval_seconds: 3600,
      projects: [{ id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"], timezone: "UTC" }],
    });
    project = config.projects[0]!;
    store = new SqliteStore(":memory:");
    forge = new FakeForge();
    engine = new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}), now: () => clock });
    engine.runUntilIdle = async () => 0;
    server = new CodeplantServer({ config, store, engine, secrets: new EnvSecretProvider({}), dashboardDir: join(root, "none") });
    const { port } = await server.start(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
    forge.addTicket(1, "One", "", "alice");
    forge.addTicket(2, "Two", "", "alice");
    forge.addTicket(3, "Three", "", "alice");
    forge.addBacklogTicket(9, "Backlog nine", ["bug"]);
    forge.addBacklogTicket(10, "Backlog ten");
    await store.createJob("app", 1, { state: "planning" });
    await store.createJob("app", 2, { state: "planning" });
    await store.createJob("app", 3, { state: "verifying", implement_runs: 1 });
    await store.savePlan({ ...emptyPlan("app"), order: ["app-1", "app-2", "app-3"], pins: { "app-2": "2026-12-11T01:00:00.000Z" } });
  }
  afterEach(async () => {
    await server?.stop();
  });

  const post = (action: string, body: unknown) =>
    fetch(`${base}/api/projects/app/plan/${action}`, { method: "POST", body: JSON.stringify(body) });

  it("AC-30 GET plan/backlog returns only open issues without the codeplant label (FakeForge)", async () => {
    setFlag("production_plan", true);
    await start();
    const res = await fetch(`${base}/api/projects/app/plan/backlog`);
    expect(res.status).toBe(200);
    expect(await res.json()).toEqual({
      issues: [
        { number: 9, title: "Backlog nine", url: "https://example.test/9" },
        { number: 10, title: "Backlog ten", url: "https://example.test/10" },
      ],
    });
  });

  it("AC-31 POST backlog-add adds the codeplant label through the server's forge, and the next intake creates a job at the chosen place", async () => {
    setFlag("production_plan", true);
    await start();
    const res = await post("backlog-add", { ticket: 9, before: "app-2" });
    expect(res.status).toBe(200);
    expect(forge.tickets.get(9)!.labels).toContain("codeplant");
    expect((await store.getPlan("app")).backlog).toEqual([{ ticket: 9, before: "app-2", by: "local", at: clock.toISOString() }]);
    // The label's actor is the bot (unknown here), not an allowlisted user.
    const [triggered] = (await forge.findTriggeredTickets("codeplant")).filter((t) => t.number === 9);
    const job = await engine.intakeTicket(project, 9, triggered!.triggeredBy);
    expect(job?.id).toBe("app-9");
    const plan = await store.getPlan("app");
    expect(plan.order).toEqual(["app-1", "app-9", "app-2", "app-3"]);
    expect(plan.backlog).toEqual([]);
    expect((await post("backlog-add", { ticket: 1, before: null })).status).toBe(409);
  });

  it("AC-32 POST backlog-remove on a planned job makes it abandoned, removes the label, posts a comment ending with <!-- codeplant -->, and removes it from the order and pins", async () => {
    setFlag("production_plan", true);
    await start();
    const res = await post("backlog-remove", { job_id: "app-2" });
    expect(res.status).toBe(200);
    expect((await store.getJob("app-2"))?.state).toBe("abandoned");
    expect(forge.tickets.get(2)!.labels).not.toContain("codeplant");
    const comment = forge.comments.filter((c) => c.ticket === 2).pop();
    expect(comment?.body).toContain("taken off the production plan by local");
    expect(comment?.body.trimEnd().endsWith("<!-- codeplant -->")).toBe(true);
    const plan = await store.getPlan("app");
    expect(plan.order).toEqual(["app-1", "app-3"]);
    expect(plan.pins).toEqual({});
    expect((await store.listEvents("app-2")).some((e) => e.type === "plan" && e.data.author === "local")).toBe(true);
  });

  it("AC-32 POST backlog-remove on a job past its first implement run answers 409 and nothing changes", async () => {
    setFlag("production_plan", true);
    await start();
    const before = await store.getPlan("app");
    const res = await post("backlog-remove", { job_id: "app-3" });
    expect(res.status).toBe(409);
    expect((await store.getJob("app-3"))?.state).toBe("verifying");
    expect(forge.tickets.get(3)!.labels).toContain("codeplant");
    expect(forge.comments.filter((c) => c.ticket === 3)).toEqual([]);
    expect(await store.getPlan("app")).toEqual(before);
  });

  it("AC-33 the backlog responses contain no token, and with the flag off the backlog endpoints answer 404", async () => {
    await start();
    expect((await fetch(`${base}/api/projects/app/plan/backlog`)).status).toBe(404);
    expect((await post("backlog-add", { ticket: 9, before: null })).status).toBe(404);
    expect((await post("backlog-remove", { job_id: "app-2" })).status).toBe(404);
    expect(forge.tickets.get(9)!.labels).not.toContain("codeplant");
    setFlag("production_plan", true);
    const texts = [
      await (await fetch(`${base}/api/projects/app/plan/backlog`)).text(),
      await (await post("backlog-add", { ticket: 9, before: null })).text(),
      await (await post("backlog-remove", { job_id: "app-1" })).text(),
    ];
    for (const text of texts) expect(text).not.toMatch(/token|ghp_|glpat-|authorization/i);
    expect(JSON.parse(texts[0]!).issues).toHaveLength(2);
  });
});
