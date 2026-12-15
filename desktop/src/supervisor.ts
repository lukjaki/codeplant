import type { ServerAddress } from "./address.js";
import type { FoundCli } from "./cli.js";
import { requireDesktopApp } from "./flag.js";
import { probe } from "./health.js";
import type { ChildHandle, Clock, Http, Spawner } from "./ports.js";

/**
 * - stopped: no factory answers /healthz.
 * - starting: the app spawned `codeplant start` and waits for /healthz.
 * - running-owned: the app's own child answers /healthz.
 * - running-external: a factory the app did not start answers /healthz (D3). The app never signals it.
 * - stopping: the app sent SIGTERM to its child and waits for it to exit.
 */
export type SupervisorState = "stopped" | "starting" | "running-owned" | "running-external" | "stopping";

export interface SupervisorOptions {
  spawner: Spawner;
  http: Http;
  clock: Clock;
  address: ServerAddress;
  /** How often the app polls the running state (D11). */
  pollMs?: number;
  /** How often start() probes /healthz while the factory starts. */
  startProbeMs?: number;
  /** How long start() waits for /healthz before it stops the child. */
  startTimeoutMs?: number;
}

export interface Supervisor {
  state(): SupervisorState;
  /** The interval for the caller's poll loop. */
  readonly pollMs: number;
  /** Probes /healthz and updates the state. */
  poll(): Promise<SupervisorState>;
  /** Spawns `codeplant start` unless a factory already answers. Resolves when it runs or failed to start. */
  start(cli: FoundCli): Promise<SupervisorState>;
  /** Sends SIGTERM to the owned child and resolves when it exits. Does nothing to an external factory. */
  stop(): Promise<void>;
  /** The app quits: the same as stop(). */
  quit(): Promise<void>;
  /**
   * Stops the owned child, waits until /healthz stops answering, then starts the factory again.
   * Does nothing unless the app owns the factory (D8).
   */
  restart(cli: FoundCli): Promise<SupervisorState>;
}

interface Owned {
  child: ChildHandle;
  exited: Promise<void>;
}

export function createSupervisor(opts: SupervisorOptions): Supervisor {
  requireDesktopApp();
  const { spawner, http, clock, address } = opts;
  const pollMs = opts.pollMs ?? 5000;
  const startProbeMs = opts.startProbeMs ?? 500;
  const startTimeoutMs = opts.startTimeoutMs ?? 60_000;
  let state: SupervisorState = "stopped";
  let owned: Owned | undefined;

  const healthy = () => probe(http, address);

  async function stopOwned(): Promise<void> {
    if (!owned) return;
    const { child, exited } = owned;
    state = "stopping";
    child.kill("SIGTERM");
    await exited;
  }

  const supervisor: Supervisor = {
    pollMs,
    state: () => state,

    async poll() {
      requireDesktopApp();
      const up = await healthy();
      if (owned) {
        if (state === "starting" || state === "running-owned") state = up ? "running-owned" : "starting";
      } else {
        state = up ? "running-external" : "stopped";
      }
      return state;
    },

    async start(cli) {
      requireDesktopApp();
      if (owned) return state;
      if (await healthy()) return (state = "running-external");
      state = "starting";
      const child = spawner.spawn(cli.path, ["start"], { env: { PATH: cli.envPath } });
      let markExited!: () => void;
      const exited = new Promise<void>((resolve) => (markExited = resolve));
      const mine: Owned = { child, exited };
      owned = mine;
      child.onExit(() => {
        if (owned === mine) {
          owned = undefined;
          state = "stopped";
        }
        markExited();
      });
      const deadline = clock.now() + startTimeoutMs;
      while (owned === mine && state === "starting") {
        if (await healthy()) {
          if (owned === mine && state === "starting") state = "running-owned";
          break;
        }
        if (clock.now() >= deadline) {
          await stopOwned();
          break;
        }
        await clock.sleep(startProbeMs);
      }
      return state;
    },

    async stop() {
      requireDesktopApp();
      await stopOwned();
    },

    async quit() {
      requireDesktopApp();
      await stopOwned();
    },

    async restart(cli) {
      requireDesktopApp();
      if (!owned) return state;
      await stopOwned();
      // The old server can answer /healthz for a short time after it exits; start() would then see it as external.
      const deadline = clock.now() + startTimeoutMs;
      while ((await healthy()) && clock.now() < deadline) await clock.sleep(startProbeMs);
      return supervisor.start(cli);
    },
  };
  return supervisor;
}
