import type { CliResult } from "./cli.js";
import { requireDesktopApp } from "./flag.js";
import type { Supervisor, SupervisorState } from "./supervisor.js";
import type { UpdateStatus } from "./update.js";

/** The tray menu model: a state label and whether each item is enabled. */
export interface MenuState {
  label: string;
  start: boolean;
  stop: boolean;
  restart: boolean;
  openDashboard: boolean;
  settings: boolean;
  quit: boolean;
}

const LABELS: Record<SupervisorState, string> = {
  stopped: "Factory stopped",
  starting: "Factory starting…",
  "running-owned": "Factory running",
  "running-external": "Factory running (external)",
  stopping: "Factory stopping…",
};

export interface MenuInput {
  cli: CliResult;
  /** The object from createSupervisor or its state string. */
  supervisor: SupervisorState | Pick<Supervisor, "state">;
  /** The restartAfterUpdate setting. When given, Restart shows only while auto-restart is off (D8). */
  restartAfterUpdate?: boolean;
  /** The status from the update watcher. */
  update?: UpdateStatus;
  /** Whether ~/.codeplant/config.yml exists. When false, Start is disabled (AC-16). Omitted means it exists. */
  configExists?: boolean;
}

export function menuState(input: MenuInput): MenuState {
  requireDesktopApp();
  const { cli } = input;
  const supervisor = typeof input.supervisor === "string" ? input.supervisor : input.supervisor.state();
  const owned = supervisor === "running-owned";
  const running = owned || supervisor === "running-external";
  let label = cli.kind === "not-found" && supervisor === "stopped" ? "codeplant CLI not found" : LABELS[supervisor];
  if (input.update === "restart-pending") label = "Restart pending";
  return {
    label,
    start: cli.kind === "found" && supervisor === "stopped" && input.configExists !== false,
    stop: owned || supervisor === "starting",
    restart: owned && input.restartAfterUpdate !== true,
    openDashboard: running,
    settings: true,
    quit: true,
  };
}
