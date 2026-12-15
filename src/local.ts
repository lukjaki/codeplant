import { setTimeout as delay } from "node:timers/promises";
import type { Config } from "./config.js";
import type { Engine } from "./engine/engine.js";
import { HeartbeatWriter } from "./heartbeat.js";
import type { SecretProvider } from "./secrets.js";
import { CodeplantServer } from "./server/server.js";
import type { JobStore } from "./store/types.js";
import type { UpdateChecker } from "./update.js";

export interface LocalOptions {
  config: Config;
  /** `--port`; the config's `server.port` when absent. */
  port?: string;
  /** `--host`; the config's `server.host` when absent. */
  host?: string;
  /** `--poll-interval <seconds>`; overrides `poll_interval_seconds` for this process only. */
  pollInterval?: string;
  /** Builds the engine and opens the store. Called only after the options are valid. */
  build: (cfg: Config, onEvent: (jobId: string) => void) => Promise<{ engine: Engine; store: JobStore; secrets: SecretProvider }>;
  /** Timestamped log lines (e.g. `shutting down`). */
  log?: (m: string) => void;
  /** Plain startup lines for the user. */
  out?: (m: string) => void;
  exit?: (code: number) => void;
  dashboardDir?: string;
}

export interface LocalHandle {
  port: number;
  host: string;
  server: CodeplantServer;
  /** Log `shutting down`, close the HTTP server and the store, then exit. Does not wait for a running tick. */
  shutdown: () => Promise<void>;
  /** Remove the SIGINT and SIGTERM handlers (for tests). */
  dispose: () => void;
}

export function parsePollInterval(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "" || !Number.isFinite(n) || n <= 0) throw new Error(`--poll-interval must be a positive number of seconds, got "${value}"`);
  return n;
}

function parsePort(value: string | undefined): number | undefined {
  if (value === undefined) return undefined;
  const n = Number(value);
  if (value.trim() === "" || !Number.isInteger(n) || n < 0 || n > 65535) throw new Error(`--port must be a port number, got "${value}"`);
  return n;
}

/**
 * `codeplant start`: the factory loop and the local dashboard in one process.
 * The server runs the engine loop (as in `serve`), with OAuth off (as in `dashboard`).
 */
export async function startLocal(opts: LocalOptions): Promise<LocalHandle> {
  const pollInterval = parsePollInterval(opts.pollInterval);
  const flagPort = parsePort(opts.port);
  const log = opts.log ?? (() => {});
  const out = opts.out ?? ((m: string) => console.log(m));
  const exit = opts.exit ?? ((code: number) => process.exit(code));

  const cfg = structuredClone(opts.config);
  if (pollInterval !== undefined) cfg.poll_interval_seconds = pollInterval;
  cfg.server.oauth = undefined;
  const port = flagPort ?? cfg.server.port;
  const host = opts.host ?? cfg.server.host;

  let server: CodeplantServer | null = null;
  const { engine, store, secrets } = await opts.build(cfg, () => void server?.publish());
  server = new CodeplantServer({ config: cfg, store, engine, secrets, log, banner: false, dashboardDir: opts.dashboardDir, heartbeat: true });
  let bound: number;
  try {
    bound = (await server.start(port, host)).port;
  } catch (e) {
    await store.close();
    throw e;
  }
  out(`codeplant: watching ${cfg.projects.map((p) => p.repo).join(", ")} every ${cfg.poll_interval_seconds}s`);
  out(`codeplant: dashboard at http://${host}:${bound}`);

  const srv = server;
  const shutdown = async () => {
    log("shutting down");
    // close() also stops the heartbeat writer, so no write races the store close below.
    await srv.close();
    await store.close();
    exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
  const dispose = () => {
    process.off("SIGINT", shutdown);
    process.off("SIGTERM", shutdown);
  };
  return { port: bound, host, server: srv, shutdown, dispose };
}

export interface RunFactoryOptions {
  config: Config;
  engine: Engine;
  store: JobStore;
  /** `run --once`: tick until idle, then return. No heartbeat. */
  once?: boolean;
  sleep?: (ms: number) => Promise<unknown>;
  out?: (m: string) => void;
  log?: (m: string) => void;
}

/**
 * `codeplant run`: tick until idle, sleep for the poll interval, repeat. The loop writes this
 * process's heartbeat (flag `factory_activity`); `--once` does not. The caller closes the store.
 */
export async function runFactory(opts: RunFactoryOptions): Promise<void> {
  const { config, engine } = opts;
  if (opts.once) return void (await engine.runUntilIdle());
  const sleep = opts.sleep ?? delay;
  const out = opts.out ?? ((m: string) => console.log(m));
  const heartbeat = new HeartbeatWriter({ store: opts.store, engine, pollIntervalSeconds: config.poll_interval_seconds, log: opts.log });
  heartbeat.start();
  try {
    out(`codeplant: watching ${config.projects.map((p) => p.repo).join(", ")} every ${config.poll_interval_seconds}s`);
    for (;;) {
      await engine.runUntilIdle();
      await sleep(config.poll_interval_seconds * 1000);
    }
  } finally {
    await heartbeat.stop();
  }
}

export interface DashboardOptions {
  config: Config;
  port: number;
  build: (cfg: Config) => Promise<{ engine: Engine; store: JobStore; secrets: SecretProvider }>;
  log?: (m: string) => void;
  /** Watches this process's own code; `GET /api/status` reports it. */
  updateChecker?: UpdateChecker;
}

export interface DashboardHandle {
  port: number;
  server: CodeplantServer;
  store: JobStore;
  /** Stop the publish timer and close the HTTP server (for tests). */
  close: () => Promise<void>;
}

/** `codeplant dashboard`: a read-only view on 127.0.0.1. The engine never ticks and no heartbeat is written. */
export async function startDashboard(opts: DashboardOptions): Promise<DashboardHandle> {
  const cfg = opts.config;
  cfg.server.oauth = undefined;
  cfg.poll_interval_seconds = 1e6;
  const { engine, store, secrets } = await opts.build(cfg);
  // Read-only view: the engine never ticks here; `codeplant run` owns the jobs.
  engine.runUntilIdle = async () => 0;
  const server = new CodeplantServer({ config: cfg, store, engine, secrets, log: opts.log, updateChecker: opts.updateChecker });
  const { port } = await server.start(opts.port, "127.0.0.1");
  const publish = setInterval(() => void server.publish(), 2000);
  return {
    port,
    server,
    store,
    close: async () => {
      clearInterval(publish);
      await server.close();
    },
  };
}
