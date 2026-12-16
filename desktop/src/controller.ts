import { readServerAddress, type ServerAddress, serverUrl } from "./address.js";
import { onAppOpen } from "./app.js";
import { type CliResult, resolveCli } from "./cli.js";
import { createFirstRun, type FirstRun, type FirstRunResult } from "./firstrun.js";
import { requireDesktopApp } from "./flag.js";
import { fetchJobs, type JobInfo } from "./jobs.js";
import { menuState } from "./menu.js";
import { createNotificationRule, type NotificationRule } from "./notify.js";
import type { Clock, Fs, Http, Notifier, Shell, Spawner, TrayView, Windows } from "./ports.js";
import { DEFAULT_SETTINGS, loadSettings, type Settings } from "./settings.js";
import { createSupervisor, type Supervisor } from "./supervisor.js";
import { createUpdateWatcher, type UpdateWatcher } from "./update.js";

export type MenuAction = "start" | "stop" | "restart" | "openDashboard" | "settings" | "quit";

export interface ControllerOptions {
  shell: Shell;
  spawner: Spawner;
  http: Http;
  fs: Fs;
  clock: Clock;
  tray: TrayView;
  windows: Windows;
  notifier: Notifier;
  /** ~/.codeplant/config.yml */
  configFile: string;
  /** The app settings file in ~/Library/Application Support/. */
  settingsFile: string;
  /** The user's login shell, usually $SHELL. */
  shellPath: string;
}

export interface Controller {
  /** Runs once when the app opens: finds the CLI, reads the settings and the config, and opens the first-run window when needed. */
  init(): Promise<void>;
  /** Runs every supervisor.pollMs: updates the running state, the jobs, the notifications and the update watcher. */
  poll(): Promise<void>;
  /** Handles a click on a tray menu item. Quit stops an owned factory; the caller then exits the app. */
  action(action: MenuAction): Promise<void>;
  /** A click on a notification opens the dashboard window (AC-18). */
  notificationClicked(): void;
  /** The user accepts the first-run offer. */
  acceptFirstRun(): Promise<FirstRunResult>;
  /** Reads the settings file again, after the Settings window saved it. */
  reloadSettings(): Promise<void>;
  /** The interval for the caller's poll loop. */
  readonly pollMs: number;
}

/** Connects the logic modules to the tray, the windows and the notifier. It holds no Tauri code. */
export function createController(opts: ControllerOptions): Controller {
  requireDesktopApp();
  const { shell, spawner, http, fs, clock, tray, windows, notifier, configFile, settingsFile } = opts;
  let settings: Settings = { ...DEFAULT_SETTINGS };
  let cli: CliResult = { kind: "not-found", envPath: "", instructions: "" };
  let address: ServerAddress = { host: "127.0.0.1", port: 7420 };
  let configExists = false;
  let jobs: JobInfo[] = [];
  let waiting = 0;
  const firstRun: FirstRun = createFirstRun({ fs, shell, configFile });
  const rule: NotificationRule = createNotificationRule({ clock, settings: () => settings });
  let supervisor: Supervisor = newSupervisor();
  let update: UpdateWatcher = newWatcher();

  function newSupervisor(): Supervisor {
    return createSupervisor({ spawner, http, clock, address });
  }
  function newWatcher(): UpdateWatcher {
    return createUpdateWatcher({ shell, clock, supervisor, settings: () => settings });
  }

  async function readConfig(): Promise<void> {
    configExists = !(await firstRun.isFirstRun());
    address = await readServerAddress(fs, configFile);
    supervisor = newSupervisor();
    update = newWatcher();
  }

  /** Finds the CLI and gives its login shell PATH to the shell, so every CLI command gets it (D7). */
  async function findCli(): Promise<void> {
    cli = await resolveCli({ cliPath: settings.cliPath, shellPath: opts.shellPath, shell, fs });
    if (cli.kind === "found") shell.setPath?.(cli.envPath);
  }

  function render(): void {
    const menu = menuState({ cli, supervisor, restartAfterUpdate: settings.restartAfterUpdate, update: update.status(), configExists });
    tray.render({
      title: waiting > 0 ? String(waiting) : "",
      tooltip: waiting > 0 ? `${menu.label} · ${waiting} waiting` : menu.label,
      menu,
    });
  }

  function openDashboard(): void {
    windows.open("dashboard", serverUrl(address));
  }

  const controller: Controller = {
    get pollMs() {
      return supervisor.pollMs;
    },

    async init() {
      requireDesktopApp();
      settings = await loadSettings(fs, settingsFile);
      await findCli();
      await readConfig();
      if (!configExists) windows.open("firstrun");
      await onAppOpen({ settings, configExists, cli, supervisor });
      await controller.poll();
    },

    async poll() {
      requireDesktopApp();
      const state = await supervisor.poll();
      if (state === "running-owned" || state === "running-external") {
        try {
          jobs = await fetchJobs(http, address);
          // The rule sees only lists that GET /api/jobs returned, so a stop or a start never
          // makes jobs that already wait look new (D4, AC-9).
          const result = rule.process(jobs);
          waiting = result.waiting;
          for (const n of result.notifications) notifier.show(n);
        } catch {
          // keep the last list and count; the next poll tries again
        }
      } else {
        jobs = [];
        waiting = 0;
      }
      if (cli.kind === "found") {
        if (update.due()) await update.check(cli);
        await update.tick(cli, jobs);
      }
      render();
    },

    async action(action) {
      requireDesktopApp();
      switch (action) {
        case "start":
          if (cli.kind === "found" && configExists) {
            const starting = supervisor.start(cli);
            render();
            await starting;
          }
          break;
        case "stop":
          await supervisor.stop();
          break;
        case "restart":
          if (cli.kind === "found") await supervisor.restart(cli);
          break;
        case "openDashboard":
          openDashboard();
          return;
        case "settings":
          windows.open("settings");
          return;
        case "quit":
          await supervisor.quit();
          return;
      }
      await controller.poll();
    },

    notificationClicked() {
      requireDesktopApp();
      openDashboard();
    },

    async acceptFirstRun() {
      requireDesktopApp();
      if (cli.kind !== "found") throw new Error(cli.instructions || "codeplant CLI not found");
      const result = await firstRun.accept(cli);
      await readConfig();
      render();
      return result;
    },

    async reloadSettings() {
      requireDesktopApp();
      const cliPath = settings.cliPath;
      settings = await loadSettings(fs, settingsFile);
      if (settings.cliPath !== cliPath) await findCli();
      render();
    },
  };
  return controller;
}
