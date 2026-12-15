import type { CliResult } from "./cli.js";
import { requireDesktopApp } from "./flag.js";
import type { SupervisorState } from "./supervisor.js";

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

export function menuState(input: { cli: CliResult; supervisor: SupervisorState }): MenuState {
  requireDesktopApp();
  const { cli, supervisor } = input;
  const owned = supervisor === "running-owned";
  const running = owned || supervisor === "running-external";
  return {
    label: cli.kind === "not-found" && supervisor === "stopped" ? "codeplant CLI not found" : LABELS[supervisor],
    start: cli.kind === "found" && supervisor === "stopped",
    stop: owned || supervisor === "starting",
    restart: owned,
    openDashboard: running,
    settings: true,
    quit: true,
  };
}
