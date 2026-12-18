import { createHmac } from "node:crypto";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { Sessions } from "../src/server/auth.js";
import { CodeplantServer } from "../src/server/server.js";
import { buildFactory, buildStatus, formatFactoryStatusJson } from "../src/status.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { computeFingerprint, UpdateChecker, writeRunStatus } from "../src/update.js";
import { FakeForge, ScriptedDriver, tempDir, writeFiles } from "./helpers.js";

const SECRET = "hook-secret";

describe("codeplant serve", () => {
  let server: CodeplantServer;
  let store: SqliteStore;
  let forge: FakeForge;
  let base: string;
  let engine: Engine;

  async function start(extra: Record<string, unknown> = {}, env: Record<string, string> = {}, updateChecker?: UpdateChecker, moreProjects: string[] = []) {
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      poll_interval_seconds: 3600,
      server: { admins: [], operators: { app: ["olivia"] }, ...extra },
      projects: [
        { id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"] },
        ...moreProjects.map((id) => ({ id, repo: `acme/${id}`, local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"] })),
      ],
    });
    store = new SqliteStore(":memory:");
    forge = new FakeForge();
    const secrets = new EnvSecretProvider({ CODEPLANT_APP_WEBHOOK_SECRET: SECRET, ...env });
    // The grill agent never finishes in these tests: intake is what we observe.
    const driver = new ScriptedDriver({ grill: () => {} });
    let s: CodeplantServer | null = null;
    engine = new Engine({ config, store, forge: () => forge, driver: () => driver, onEvent: () => void s?.publish() });
    engine.runUntilIdle = async () => 0;
    s = server = new CodeplantServer({ config, store, engine, secrets, dashboardDir: join(root, "none"), updateChecker });
    const { port } = await server.start(0, "127.0.0.1");
    base = `http://127.0.0.1:${port}`;
  }

  afterEach(async () => {
    await server.stop();
  });

  describe("process status", () => {
    it("AC-6 reports the server's own update and the run process status from data_dir", async () => {
      const code = tempDir();
      writeFiles(code, { "package.json": JSON.stringify({ version: "0.0.1" }), "dist/cli.js": "old\n" });
      const dir = join(code, "dist");
      const checker = new UpdateChecker({ dir, log: () => {} });
      await start({}, {}, checker);
      writeFiles(dir, { "cli.js": "new\n" });
      checker.check();
      const runStart = { version: "0.0.1", hash: "a".repeat(64) };
      const runNow = { version: "0.0.2", hash: "b".repeat(64) };
      writeRunStatus(server.config.data_dir, { restart_needed: true, start: runStart, current: runNow });
      const body = (await (await fetch(`${base}/api/status`)).json()) as Record<string, Record<string, unknown>>;
      expect(body.server).toEqual({ restart_needed: true, start: checker.start, current: computeFingerprint(dir) });
      expect(body.server!.start).not.toEqual(body.server!.current);
      expect(body.run).toMatchObject({ restart_needed: true, start: runStart, current: runNow });
    });

    it("AC-7 reports no restart for the server and no known run process status", async () => {
      await start();
      const body = (await (await fetch(`${base}/api/status`)).json()) as Record<string, unknown>;
      expect(body).toEqual({ server: { restart_needed: false, start: null, current: null }, run: null });
    });
  });

  describe("without OAuth (local)", () => {
    beforeEach(() => start());

    it("serves health, me, projects and jobs to loopback callers as admin", async () => {
      expect(await (await fetch(`${base}/healthz`)).json()).toEqual({ ok: true });
      expect(await (await fetch(`${base}/api/me`)).json()).toMatchObject({ login: "local", role: "admin" });
      expect(await (await fetch(`${base}/api/projects`)).json()).toEqual([{ id: "app", repo: "acme/app", forge: "github" }]);
      await store.createJob("app", 7);
      const jobs = (await (await fetch(`${base}/api/jobs`)).json()) as { id: string }[];
      expect(jobs.map((j) => j.id)).toEqual(["app-7"]);
      const detail = (await (await fetch(`${base}/api/jobs/app-7`)).json()) as { job: { id: string }; runs: unknown[] };
      expect(detail.job.id).toBe("app-7");
      expect(detail.runs).toEqual([]);
      expect((await fetch(`${base}/api/jobs/nope`)).status).toBe(404);
    });

    it("rejects webhooks with a bad signature and starts jobs from good ones", async () => {
      forge.addTicket(3, "Do it", "body", null, "other");
      const body = JSON.stringify({ action: "labeled", label: { name: "codeplant" }, issue: { number: 3 }, sender: { login: "alice" } });
      const bad = await fetch(`${base}/webhooks/app`, { method: "POST", body, headers: { "x-github-event": "issues", "x-hub-signature-256": "sha256=00" } });
      expect(bad.status).toBe(401);
      const sig = "sha256=" + createHmac("sha256", SECRET).update(body).digest("hex");
      const ok = await fetch(`${base}/webhooks/app`, { method: "POST", body, headers: { "x-github-event": "issues", "x-hub-signature-256": sig } });
      expect(ok.status).toBe(202);
      expect((await store.getJob("app-3"))?.state).toBe("grilling");
      expect((await fetch(`${base}/webhooks/zzz`, { method: "POST", body })).status).toBe(404);
    });

    it("starts a job from a /codeplant comment by an allowlisted user only", async () => {
      forge.addTicket(4, "Do it", "body", null, "other");
      await server.onForgeEvent(server.config.projects[0]!, { kind: "ticket_comment", ticket: 4, comment: { id: 1, author: "mallory", body: "/codeplant", createdAt: "" } });
      expect(await store.getJob("app-4")).toBeUndefined();
      await server.onForgeEvent(server.config.projects[0]!, { kind: "ticket_comment", ticket: 4, comment: { id: 2, author: "alice", body: "/codeplant", createdAt: "" } });
      expect((await store.getJob("app-4"))?.state).toBe("grilling");
    });

    it("streams events over SSE and replays after Last-Event-ID", async () => {
      const job = await store.createJob("app", 9);
      await engine.ctx.event(job, "intake", { ticket: "x" });
      const ctrl = new AbortController();
      const res = await fetch(`${base}/api/stream`, { headers: { "last-event-id": "0" }, signal: ctrl.signal });
      const reader = res.body!.getReader();
      let text = "";
      const until = async (needle: string) => {
        while (!text.includes(needle)) text += new TextDecoder().decode((await reader.read()).value);
      };
      await until('"type":"intake"');
      expect(text).toContain("event: hello");
      await engine.ctx.transition(job, "planning");
      await until('"to":"planning"');
      expect(text).toMatch(/event: job_event\nid: 2\n/);
      ctrl.abort();
    });

    it("lets operators cancel and replay jobs", async () => {
      const job = await store.createJob("app", 11, { approved_spec_hash: "h", state: "escalated" });
      const replay = await fetch(`${base}/api/jobs/${job.id}/replay`, { method: "POST", body: JSON.stringify({ from: "implement" }) });
      expect(replay.status).toBe(200);
      expect((await store.getJob(job.id))?.state).toBe("implementing");
      expect((await fetch(`${base}/api/jobs/${job.id}/replay`, { method: "POST", body: "{}" })).status).toBe(400);
      await fetch(`${base}/api/jobs/${job.id}/cancel`, { method: "POST" });
      expect((await store.getJob(job.id))?.state).toBe("abandoned");
      expect((await fetch(`${base}/api/jobs/${job.id}/cancel`, { method: "POST" })).status).toBe(409);
    });

    it("serves the ledger and station stats", async () => {
      const ledger = (await (await fetch(`${base}/api/ledger?project=app`)).json()) as { groups: unknown[] };
      expect(ledger.groups).toHaveLength(2);
      const stations = (await (await fetch(`${base}/api/stations`)).json()) as { station: string }[];
      expect(stations.map((s) => s.station)).toContain("merge_queue");
    });
  });

  describe("serve regressions", () => {
    it("AC-9 serve still logs codeplant serve: http://<host>:<port>", async () => {
      const root = tempDir();
      const config = parseConfig({ data_dir: join(root, "data"), projects: [{ id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"] }] });
      const st = new SqliteStore(":memory:");
      const e = new Engine({ config, store: st, forge: () => new FakeForge(), driver: () => new ScriptedDriver({}) });
      e.runUntilIdle = async () => 0;
      const logs: string[] = [];
      server = new CodeplantServer({ config, store: st, engine: e, secrets: new EnvSecretProvider({}), log: (m) => logs.push(m) });
      const { port } = await server.start(0, "127.0.0.1");
      expect(logs).toContain(`codeplant serve: http://127.0.0.1:${port}`);
    });

    it("AC-9 stop() still waits for the running tick", async () => {
      await start();
      let release = () => {};
      let entered = false;
      engine.runUntilIdle = () =>
        new Promise<number>((r) => {
          entered = true;
          release = () => r(0);
        });
      server.wake(0);
      while (!entered) await new Promise((r) => setTimeout(r, 10));
      let stopped = false;
      const stopping = server.stop().then(() => (stopped = true));
      await new Promise((r) => setTimeout(r, 200));
      expect(stopped).toBe(false);
      release();
      await stopping;
      expect(stopped).toBe(true);
    });
  });

  describe("GET /api/status", () => {
    const oauth = { oauth: { provider: "github", client_id: "cid" } };
    const oauthEnv = { CODEPLANT_OAUTH_CLIENT_SECRET: "cs", CODEPLANT_SESSION_SECRET: "ss" };

    it("AC-24 GET /api/status returns { factory, projects } with only the visible project", async () => {
      setFlag("factory_activity", true);
      await start(oauth, oauthEnv, undefined, ["other"]);
      const now = new Date().toISOString();
      await store.writeHeartbeat({ host: "box", pid: 4242, written_at: now, last_tick_at: now, poll_interval_seconds: 60, jobs: [] });
      await store.createJob("app", 1);
      await store.createJob("other", 2);
      const viewer = `codeplant_session=${new Sessions("ss").issue("victor", ["app"])}`;

      const res = await fetch(`${base}/api/status`, { headers: { cookie: viewer } });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { factory: Record<string, unknown>; projects: { project_id: string }[] };
      expect(body.factory).toEqual({ running: true, last_tick_at: now, pid: 4242, host: "box", poll_interval_seconds: 60 });
      expect(body.projects.map((p) => p.project_id)).toEqual(["app"]);

      const jobs = await store.listJobs({ activeOnly: false });
      const view = buildFactory(await store.listHeartbeats(), new Date());
      const projects = buildStatus([{ id: "app", limits: {} }] as Parameters<typeof buildStatus>[0], jobs, new Map(), new Date(), view);
      const cli = JSON.parse(formatFactoryStatusJson(view.factory, projects)) as typeof body;
      expect(Object.keys(body).sort()).toEqual(Object.keys(cli).sort());
      expect(Object.keys(body).sort()).toEqual(["factory", "projects"]);
      expect(Object.keys(body.factory).sort()).toEqual(Object.keys(cli.factory).sort());
      expect(Object.keys(body.projects[0]!).sort()).toEqual(Object.keys(cli.projects[0]!).sort());
    });

    it("GET /api/status leaves out factory and projects while factory_activity is off", async () => {
      await start();
      const body = (await (await fetch(`${base}/api/status`)).json()) as Record<string, unknown>;
      expect(Object.keys(body).sort()).toEqual(["run", "server"]);
    });

    it("AC-24 GET /api/processes returns the restart status while factory_activity is on", async () => {
      setFlag("factory_activity", true);
      await start();
      const body = (await (await fetch(`${base}/api/processes`)).json()) as Record<string, unknown>;
      expect(body).toEqual({ server: { restart_needed: false, start: null, current: null }, run: null });
    });

    it("GET /api/processes is 404 while factory_activity is off", async () => {
      await start();
      expect((await fetch(`${base}/api/processes`)).status).toBe(404);
    });
  });

  describe("with OAuth", () => {
    beforeEach(() =>
      start({ oauth: { provider: "github", client_id: "cid" } }, { CODEPLANT_OAUTH_CLIENT_SECRET: "cs", CODEPLANT_SESSION_SECRET: "ss" }),
    );

    it("requires a session, scopes projects and enforces operator roles", async () => {
      expect((await fetch(`${base}/api/me`)).status).toBe(401);
      const login = await fetch(`${base}/auth/login`, { redirect: "manual" });
      expect(login.headers.get("location")).toContain("github.com/login/oauth/authorize?client_id=cid");

      const sessions = new Sessions("ss");
      const viewer = `codeplant_session=${sessions.issue("victor", ["app"])}`;
      const operator = `codeplant_session=${sessions.issue("olivia", ["app"])}`;
      const outsider = `codeplant_session=${sessions.issue("eve", [])}`;
      expect(await (await fetch(`${base}/api/me`, { headers: { cookie: viewer } })).json()).toMatchObject({ login: "victor", role: "viewer" });
      expect(await (await fetch(`${base}/api/projects`, { headers: { cookie: outsider } })).json()).toEqual([]);

      const job = await store.createJob("app", 5);
      expect((await fetch(`${base}/api/jobs/${job.id}`, { headers: { cookie: outsider } })).status).toBe(404);
      expect((await fetch(`${base}/api/jobs/${job.id}/cancel`, { method: "POST", headers: { cookie: viewer } })).status).toBe(403);
      expect((await fetch(`${base}/api/jobs/${job.id}/cancel`, { method: "POST", headers: { cookie: operator } })).status).toBe(200);

      const forged = `codeplant_session=${sessions.issue("victor", ["app"]).replace(/\.[^.]+$/, ".bad")}`;
      expect((await fetch(`${base}/api/me`, { headers: { cookie: forged } })).status).toBe(401);
    });
  });
});
