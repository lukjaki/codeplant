import type { CliResult } from "./cli.js";
import { requireDesktopApp } from "./flag.js";
import type { Settings } from "./settings.js";
import type { Supervisor } from "./supervisor.js";

export interface AppOpenInput {
  settings: Settings;
  /** Whether ~/.codeplant/config.yml exists. */
  configExists: boolean;
  cli: CliResult;
  supervisor: Supervisor;
}

/**
 * Runs when the app opens. It starts the factory only when the start-on-open setting is on,
 * the config file exists, the CLI is found and no factory answers /healthz. Returns whether it started one.
 */
export async function onAppOpen(input: AppOpenInput): Promise<boolean> {
  requireDesktopApp();
  const { settings, configExists, cli, supervisor } = input;
  if ((await supervisor.poll()) !== "stopped") return false;
  if (!settings.startOnOpen || !configExists || cli.kind !== "found") return false;
  await supervisor.start(cli);
  return true;
}
