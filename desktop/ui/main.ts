/** The hidden main page: it reads the flags, starts the controller and runs the poll loop. */
import { emit, listen } from "@tauri-apps/api/event";
import { Menu, MenuItem } from "@tauri-apps/api/menu";
import { TrayIcon } from "@tauri-apps/api/tray";
import { getAllWebviewWindows } from "@tauri-apps/api/webviewWindow";
import { isPermissionGranted, onAction, requestPermission } from "@tauri-apps/plugin-notification";
import { type Controller, createController, type MenuAction } from "../src/controller.js";
import { loadConfigFlags } from "../src/flag.js";
import { browserClock, tauriFs, tauriHttp, tauriNotifier, tauriShell, tauriSpawner, tauriTray, tauriWindows } from "./adapters.js";
import { appPaths } from "./paths.js";

async function quitApp(): Promise<void> {
  const windows = await getAllWebviewWindows();
  for (const w of windows) if (w.label !== "main") await w.destroy();
  for (const w of windows) if (w.label === "main") await w.destroy();
}

/** With `desktop_app` off the app runs no logic: it shows a short notice and Quit. */
async function flagOffTray(): Promise<void> {
  const notice = await MenuItem.new({ text: 'The desktop app is behind the "desktop_app" flag. Add it under flags: in ~/.codeplant/config.yml.', enabled: false });
  const quit = await MenuItem.new({ text: "Quit", action: () => void quitApp() });
  await TrayIcon.new({ id: "codeplant", title: "codeplant", menu: await Menu.new({ items: [notice, quit] }) });
}

async function main(): Promise<void> {
  const shell = tauriShell();
  const fs = tauriFs(shell);
  const { configFile, settingsFile } = await appPaths();
  if (!(await loadConfigFlags(fs, configFile))) return flagOffTray();

  const loginShell = (await shell.run("/bin/sh", ["-c", 'printf %s "$SHELL"'])).stdout.trim() || "/bin/zsh";
  let controller: Controller | undefined;
  const onMenu = (action: MenuAction) => {
    if (!controller) return;
    void controller.action(action).then(() => (action === "quit" ? quitApp() : undefined));
  };
  const tray = await tauriTray(onMenu);
  controller = createController({
    shell,
    spawner: tauriSpawner,
    http: tauriHttp,
    fs,
    clock: browserClock,
    tray,
    windows: tauriWindows,
    notifier: tauriNotifier,
    configFile,
    settingsFile,
    shellPath: loginShell,
  });
  const c = controller;

  if (!(await isPermissionGranted())) await requestPermission();
  await onAction(() => c.notificationClicked());
  await listen("settings-saved", () => void c.reloadSettings());
  await listen("firstrun-accept", async () => {
    try {
      await emit("firstrun-result", await c.acceptFirstRun());
    } catch (e) {
      await emit("firstrun-result", { written: false, doctor: "", error: e instanceof Error ? e.message : String(e) });
    }
  });

  await c.init();
  const loop = async () => {
    try {
      await c.poll();
    } finally {
      setTimeout(loop, c.pollMs);
    }
  };
  setTimeout(loop, c.pollMs);
}

/**
 * A startup failure (for example a Tauri call the capability does not grant) would otherwise
 * leave the app running with no menu-bar icon and no message. Show the error and Quit instead.
 */
async function errorTray(e: unknown): Promise<void> {
  const message = e instanceof Error ? e.message : String(e);
  console.error("codeplant could not start:", e);
  const notice = await MenuItem.new({ text: `codeplant could not start: ${message}`, enabled: false });
  const quit = await MenuItem.new({ text: "Quit", action: () => void quitApp() });
  await TrayIcon.new({ id: "codeplant-error", title: "codeplant ⚠", menu: await Menu.new({ items: [notice, quit] }) });
}

main().catch((e: unknown) => errorTray(e).catch((e2: unknown) => console.error("codeplant could not show the error:", e2)));
