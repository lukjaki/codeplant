/** The hidden main page: it starts the controller and runs the poll loop. */
import { emit, listen } from "@tauri-apps/api/event";
import { Menu, MenuItem } from "@tauri-apps/api/menu";
import { homeDir } from "@tauri-apps/api/path";
import { TrayIcon } from "@tauri-apps/api/tray";
import { getAllWebviewWindows } from "@tauri-apps/api/webviewWindow";
import { isPermissionGranted, onAction, requestPermission } from "@tauri-apps/plugin-notification";
import { type Controller, createController, type MenuAction } from "../src/controller.js";
import { browserClock, tauriFs, tauriHttp, tauriNotifier, tauriShell, tauriSpawner, tauriTray, tauriWindows } from "./adapters.js";
import { appPaths } from "./paths.js";
import { floorBridge } from "./floor-bridge.js";

async function quitApp(): Promise<void> {
  const windows = await getAllWebviewWindows();
  for (const w of windows) if (w.label !== "main") await w.destroy();
  for (const w of windows) if (w.label === "main") await w.destroy();
}

async function main(): Promise<void> {
  const shell = tauriShell();
  const fs = tauriFs(shell);
  const { configFile, settingsFile } = await appPaths();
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
    home: await homeDir(),
    onJobs: await floorBridge(fs, tauriHttp, configFile),
  });
  const c = controller;

  try {
    await onAction(({ notification }) => {
      const id = notification?.extra?.jobId;
      c.notificationClicked(typeof id === "string" ? id : undefined);
    });
    if (!(await isPermissionGranted())) await requestPermission();
  } catch (error) {
    console.warn("Desktop notifications unavailable", error);
  }
  await listen("settings-saved", () => void c.reloadSettings());
  await listen("floor-start", () => onMenu("start"));
  await listen("floor-settings", () => onMenu("settings"));
  await listen("firstrun-accept", async () => {
    try {
      await emit("firstrun-result", await c.acceptFirstRun());
    } catch (e) {
      await emit("firstrun-result", { written: false, doctor: "", error: e instanceof Error ? e.message : String(e) });
    }
  });

  await c.init();
  if (await fs.exists(configFile)) await c.action("openDashboard");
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
