import { execFile } from "node:child_process";
import { createServer } from "node:net";
import { join } from "node:path";
import { promisify } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { type Config, parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { type LocalHandle, parsePollInterval, startLocal } from "../src/local.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, type ScriptContext, tempDir, writeFiles } from "./helpers.js";

const run = promisify(execFile);

interface Setup {
  config: Config;
  forge: FakeForge;
  store: SqliteStore;
  driver: ScriptedDriver;
  output: string[];
  logs: string[];
  exits: number[];
  ticks: number;
  builds: number;
  storeClosed: boolean;
  engine: Engine | null;
  dashboardDir: string;
}

let handle: LocalHandle | null = null;

afterEach(async () => {
  handle?.dispose();
  await handle?.server.close();
  handle = null;
});

async function setup(grill: (ctx: ScriptContext) => void | Promise<void> = () => {}, extra: { server?: Record<string, unknown>; poll?: number } = {}): Promise<Setup> {
  const root = tempDir();
  const { origin, local } = await makeRepo(root, SAMPLE_REPO);
  const dashboardDir = join(root, "dashboard");
  writeFiles(dashboardDir, { "index.html": "<!doctype html><title>floor</title>" });
  const config = parseConfig({
    data_dir: join(root, "data"),
    poll_interval_seconds: extra.poll ?? 3600,
    server: { admins: [], ...extra.server },
    projects: [{ id: "app", repo: "o/r", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"] }],
  });
  const s: Setup = {
    config,
    forge: new FakeForge("o/r", origin),
    store: new SqliteStore(":memory:"),
    driver: new ScriptedDriver({ grill }),
    output: [],
    logs: [],
    exits: [],
    ticks: 0,
    builds: 0,
    storeClosed: false,
    engine: null,
    dashboardDir,
  };
  return s;
}

/** Launches `start` with `--port 0` unless the test passes its own flags. */
function launch(s: Setup, flags: { port?: string; host?: string; pollInterval?: string } = { port: "0" }): Promise<LocalHandle> {
  return startLocal({
    config: s.config,
    port: flags.port,
    host: flags.host,
    pollInterval: flags.pollInterval,
    dashboardDir: s.dashboardDir,
    log: (m) => s.logs.push(m),
    out: (m) => s.output.push(m),
    exit: (code) => s.exits.push(code),
    build: async (cfg, onEvent) => {
      s.builds++;
      const engine = new Engine({ config: cfg, store: s.store, forge: () => s.forge, driver: () => s.driver, onEvent });
      const runUntilIdle = engine.runUntilIdle.bind(engine);
      engine.runUntilIdle = async (max?: number) => {
        s.ticks++;
        return runUntilIdle(max);
      };
      const close = s.store.close.bind(s.store);
      s.store.close = async () => {
        s.storeClosed = true;
        await close();
      };
      s.engine = engine;
      return { engine, store: s.store, secrets: new EnvSecretProvider({}) };
    },
  }).then((h) => (handle = h));
}

async function until(check: () => boolean | Promise<boolean>, timeoutMs = 5000): Promise<void> {
  const end = Date.now() + timeoutMs;
  while (!(await check())) {
    if (Date.now() > end) throw new Error("timed out");
    await new Promise((r) => setTimeout(r, 20));
  }
}

async function freePort(): Promise<number> {
  const srv = createServer();
  await new Promise<void>((ok) => srv.listen(0, "127.0.0.1", ok));
  const addr = srv.address();
  const port = typeof addr === "object" && addr ? addr.port : 0;
  await new Promise<void>((ok) => srv.close(() => ok()));
  return port;
}

describe("codeplant start", () => {
  it("AC-1 serves the dashboard root with status 200 and runs an engine tick", async () => {
    const s = await setup();
    s.forge.addTicket(1, "Do it", "body", "alice");
    const h = await launch(s);
    const res = await fetch(`http://127.0.0.1:${h.port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain("floor");
    await until(() => s.ticks > 0);
    await until(async () => (await s.store.getJob("app-1")) !== undefined);
  });

  it("AC-2 prints the watching line and the dashboard URL with the bound port, and no codeplant serve: line", async () => {
    const s = await setup(() => {}, { poll: 60 });
    const h = await launch(s);
    expect(h.port).toBeGreaterThan(0);
    const all = [...s.output, ...s.logs];
    expect(s.output).toContain("codeplant: watching o/r every 60s");
    expect(s.output).toContain(`codeplant: dashboard at http://127.0.0.1:${h.port}`);
    expect(all.some((l) => l.includes("codeplant serve:"))).toBe(false);
  });

  it("AC-3 --poll-interval 5 overrides the config interval and the startup line says every 5s", async () => {
    const s = await setup(() => {}, { poll: 60 });
    const h = await launch(s, { port: "0", pollInterval: "5" });
    expect(h.server.config.poll_interval_seconds).toBe(5);
    expect(s.output).toContain("codeplant: watching o/r every 5s");
    expect(s.config.poll_interval_seconds).toBe(60);
  });

  it("AC-4 rejects --poll-interval 0, -3 and abc before it opens the store or the HTTP server", async () => {
    for (const bad of ["0", "-3", "abc"]) {
      expect(() => parsePollInterval(bad)).toThrow(/--poll-interval/);
      const s = await setup();
      await expect(launch(s, { port: "0", pollInterval: bad })).rejects.toThrow(/--poll-interval/);
      expect(s.builds).toBe(0);
      expect(s.output).toEqual([]);
    }
    expect(parsePollInterval("2.5")).toBe(2.5);
    expect(parsePollInterval(undefined)).toBeUndefined();
  });

  it("AC-5 binds to server.host and server.port from the config, and the flags win over the config", async () => {
    const port = await freePort();
    const s = await setup(() => {}, { server: { host: "127.0.0.1", port } });
    const h = await launch(s, {});
    expect(h.port).toBe(port);
    expect(s.output).toContain(`codeplant: dashboard at http://127.0.0.1:${port}`);
    h.dispose();
    await h.server.close();

    const s2 = await setup(() => {}, { server: { host: "0.0.0.0", port } });
    const h2 = await launch(s2, { port: "0", host: "127.0.0.1" });
    expect(h2.port).not.toBe(port);
    expect(s2.output).toContain(`codeplant: dashboard at http://127.0.0.1:${h2.port}`);
    expect((await fetch(`http://127.0.0.1:${h2.port}/healthz`)).status).toBe(200);
  });

  it("AC-6 a loopback caller gets the jobs API as admin when server.oauth is set", async () => {
    const s = await setup(() => {}, { server: { oauth: { provider: "github", client_id: "cid" } } });
    const h = await launch(s);
    await s.store.createJob("app", 7);
    const res = await fetch(`http://127.0.0.1:${h.port}/api/jobs`, { redirect: "manual" });
    expect(res.status).toBe(200);
    expect(((await res.json()) as { id: string }[]).map((j) => j.id)).toEqual(["app-7"]);
    expect(await (await fetch(`http://127.0.0.1:${h.port}/api/me`)).json()).toMatchObject({ role: "admin" });
    expect(s.config.server.oauth).toBeDefined();
  });

  it("AC-7 shutdown does not wait for a blocked tick", async () => {
    let release = () => {};
    const blocked = new Promise<void>((r) => (release = r));
    const s = await setup(() => blocked);
    s.forge.addTicket(1, "Do it", "body", "alice");
    const h = await launch(s);
    try {
      await until(() => s.driver.calls.includes("grill"));
      const t0 = Date.now();
      await h.shutdown();
      expect(Date.now() - t0).toBeLessThan(2000);
      expect(s.logs).toContain("shutting down");
      expect(s.storeClosed).toBe(true);
      expect(s.exits).toEqual([0]);
      await expect(fetch(`http://127.0.0.1:${h.port}/healthz`)).rejects.toThrow();
      expect(process.listeners("SIGINT")).toContain(h.shutdown);
    } finally {
      release();
    }
  });

  it("AC-8 an SSE client receives a job_event when the engine emits an event", async () => {
    const s = await setup();
    const h = await launch(s);
    const ctrl = new AbortController();
    const res = await fetch(`http://127.0.0.1:${h.port}/api/stream`, { signal: ctrl.signal });
    const reader = res.body!.getReader();
    let text = "";
    const read = async (needle: string) => {
      while (!text.includes(needle)) text += new TextDecoder().decode((await reader.read()).value);
    };
    await read("event: hello");
    const job = await s.store.createJob("app", 9);
    const t0 = Date.now();
    await s.engine!.ctx.event(job, "intake", { ticket: "x" });
    await read('"type":"intake"');
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(text).toContain("event: job_event");
    ctrl.abort();
  });

  it("AC-9 the CLI help for run, dashboard and serve keeps the current options, and start lists its flags", async () => {
    const help = async (...args: string[]) => (await run("pnpm", ["exec", "tsx", "src/cli.ts", ...args, "--help"])).stdout;
    const [runHelp, dashHelp, serveHelp, startHelp] = await Promise.all([help("run"), help("dashboard"), help("serve"), help("start")]);
    expect(runHelp).toContain("--once");
    expect(runHelp).not.toMatch(/--poll-interval|--host|--port/);
    expect(dashHelp).toContain("--port <n>");
    expect(dashHelp).not.toMatch(/--poll-interval|--host/);
    expect(serveHelp).toContain("--port <n>");
    expect(serveHelp).toContain("--host <host>");
    expect(serveHelp).not.toContain("--poll-interval");
    for (const flag of ["--port <n>", "--host <host>", "--poll-interval <seconds>"]) expect(startHelp).toContain(flag);
  }, 30_000);
});

