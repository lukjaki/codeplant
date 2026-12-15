import type { FoundCli } from "./cli.js";
import { requireDesktopApp } from "./flag.js";
import { isActive, type JobInfo } from "./jobs.js";
import type { Clock, Shell } from "./ports.js";
import type { Settings } from "./settings.js";
import type { Supervisor } from "./supervisor.js";

/**
 * - idle: no new CLI version, or nothing to do about it.
 * - restart-pending: the app restarts its own factory when no job is active (D8).
 * - restart-available: a new version exists, the app owns the factory, and auto-restart is off.
 */
export type UpdateStatus = "idle" | "restart-pending" | "restart-available";

export interface UpdateWatcherOptions {
  shell: Shell;
  clock: Clock;
  supervisor: Pick<Supervisor, "state" | "restart">;
  /** Returns the current settings, so a change in Settings applies at the next check or tick. */
  settings: () => Settings;
  /** How often the caller runs check() (D8). */
  intervalMs?: number;
}

export interface UpdateWatcher {
  readonly intervalMs: number;
  /** True when no check ran yet or intervalMs passed since the last check. */
  due(): boolean;
  /** Runs `codeplant --version` and compares the output with the recorded version. */
  check(cli: FoundCli): Promise<UpdateStatus>;
  /** Restarts the owned factory when a restart is pending and no job is active. */
  tick(cli: FoundCli, jobs: readonly JobInfo[]): Promise<UpdateStatus>;
  status(): UpdateStatus;
}

export function createUpdateWatcher(opts: UpdateWatcherOptions): UpdateWatcher {
  requireDesktopApp();
  const { shell, clock, supervisor } = opts;
  const intervalMs = opts.intervalMs ?? 30 * 60 * 1000;
  /** The version the running factory uses. */
  let current: string | undefined;
  /** The newest version that `--version` reported. */
  let latest: string | undefined;
  let pending = false;
  let lastCheck: number | undefined;

  const owned = () => supervisor.state() === "running-owned";
  const autoRestart = () => opts.settings().restartAfterUpdate;

  function status(): UpdateStatus {
    if (pending) return "restart-pending";
    if (latest !== current && owned() && !autoRestart()) return "restart-available";
    return "idle";
  }

  async function readVersion(cli: FoundCli): Promise<string | undefined> {
    try {
      const r = await shell.run(cli.path, ["--version"]);
      const out = r.stdout.trim();
      return r.code === 0 && out ? out : undefined;
    } catch {
      return undefined;
    }
  }

  return {
    intervalMs,

    due() {
      requireDesktopApp();
      return lastCheck === undefined || clock.now() - lastCheck >= intervalMs;
    },

    async check(cli) {
      requireDesktopApp();
      lastCheck = clock.now();
      const version = await readVersion(cli);
      if (version === undefined) return status();
      if (current === undefined) {
        current = latest = version;
        return status();
      }
      latest = version;
      if (latest !== current && owned() && autoRestart()) pending = true;
      return status();
    },

    async tick(cli, jobs) {
      requireDesktopApp();
      if (!pending) return status();
      if (!owned() || !autoRestart()) {
        pending = false;
        return status();
      }
      if (jobs.some((j) => isActive(j.state))) return status();
      await supervisor.restart(cli);
      pending = false;
      current = latest;
      return status();
    },

    status() {
      requireDesktopApp();
      return status();
    },
  };
}
