/**
 * Tauri adapters for the ports in desktop/src/ports.ts. They contain no decisions: all logic is
 * in desktop/src, which vitest tests with fakes.
 */
import { defaultWindowIcon } from "@tauri-apps/api/app";
import { Menu, MenuItem, PredefinedMenuItem } from "@tauri-apps/api/menu";
import { TrayIcon } from "@tauri-apps/api/tray";
import { WebviewWindow } from "@tauri-apps/api/webviewWindow";
import { exists, mkdir, readTextFile, writeTextFile } from "@tauri-apps/plugin-fs";
import { fetch } from "@tauri-apps/plugin-http";
import { sendNotification } from "@tauri-apps/plugin-notification";
import { Command } from "@tauri-apps/plugin-shell";
import type { MenuAction } from "../src/controller.js";
import type { MenuState } from "../src/menu.js";
import type { ChildHandle, Clock, Fs, Http, Notifier, Shell, Spawner, TrayView, WindowName, Windows } from "../src/ports.js";

/**
 * The shell plugin runs only the commands the capability names. The app names one: /bin/sh.
 * `exec "$0" "$@"` replaces sh with the real command, so the pid stays the same.
 */
const EXEC = 'exec "$0" "$@"';

function sh(command: string, args: string[], env?: Record<string, string>) {
  return Command.create("sh", ["-c", EXEC, command, ...args], env ? { env } : {});
}

/** Runs commands with the login shell PATH once `setPath` received it. */
export function tauriShell(): Shell & { setPath(path: string): void } {
  let path = "";
  return {
    setPath(p) {
      path = p;
    },
    async run(command, args) {
      const r = await sh(command, args, path ? { PATH: path } : undefined).execute();
      return { code: r.code ?? 1, stdout: r.stdout, stderr: r.stderr };
    },
  };
}

export const tauriSpawner: Spawner = {
  spawn(command, args, options) {
    const cmd = sh(command, args, options.env);
    const listeners: ((code: number | null) => void)[] = [];
    let exited: { code: number | null } | undefined;
    const exit = (code: number | null) => {
      if (exited) return;
      exited = { code };
      for (const l of listeners) l(code);
    };
    cmd.on("close", (e) => exit(e.code));
    cmd.on("error", () => exit(null));
    const child = cmd.spawn().catch(() => {
      exit(null);
      return undefined;
    });
    const handle: ChildHandle = {
      kill() {
        // Child.kill() does not send SIGTERM; the factory needs it to stop cleanly (D3).
        void child.then((c) => c && sh("kill", ["-TERM", String(c.pid)]).execute());
      },
      onExit(listener) {
        if (exited) listener(exited.code);
        else listeners.push(listener);
      },
    };
    return handle;
  },
};

/** The http plugin's fetch runs in Rust, so the server needs no CORS headers. */
export const tauriHttp: Http = {
  async getJson(url) {
    const r = await fetch(url, { method: "GET", connectTimeout: 2000 });
    const text = await r.text();
    let body: unknown = undefined;
    try {
      body = JSON.parse(text);
    } catch {
      body = text;
    }
    return { status: r.status, body };
  },
};

export function tauriFs(shell: Shell): Fs {
  return {
    exists: (path) => exists(path),
    isExecutable: async (path) => (await shell.run("test", ["-x", path])).code === 0,
    readText: (path) => readTextFile(path),
    writeText: (path, text) => writeTextFile(path, text),
    createText: (path, text) => writeTextFile(path, text, { createNew: true }),
    mkdir: (path) => mkdir(path, { recursive: true }),
  };
}

export const browserClock: Clock = {
  now: () => Date.now(),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
};

const ITEMS: { action: MenuAction; text: string; key: keyof MenuState }[] = [
  { action: "start", text: "Start", key: "start" },
  { action: "stop", text: "Stop", key: "stop" },
  { action: "restart", text: "Restart", key: "restart" },
  { action: "openDashboard", text: "Open dashboard", key: "openDashboard" },
  { action: "settings", text: "Settings…", key: "settings" },
  { action: "quit", text: "Quit", key: "quit" },
];

/** The menu-bar icon. The title next to the icon shows the waiting count. */
export async function tauriTray(onAction: (action: MenuAction) => void): Promise<TrayView> {
  const label = await MenuItem.new({ id: "label", text: "codeplant", enabled: false });
  const items = await Promise.all(
    ITEMS.map((i) => MenuItem.new({ id: i.action, text: i.text, enabled: false, action: () => onAction(i.action) })),
  );
  const separator = await PredefinedMenuItem.new({ item: "Separator" });
  const menu = await Menu.new({ items: [label, separator, ...items] });
  const icon = await defaultWindowIcon();
  const tray = await TrayIcon.new({ id: "codeplant", menu, tooltip: "codeplant", ...(icon ? { icon } : {}) });
  return {
    render(view) {
      void tray.setTitle(view.title || null);
      void tray.setTooltip(view.tooltip);
      void label.setText(view.menu.label);
      ITEMS.forEach((i, k) => {
        const item = items[k];
        if (!item) return;
        void item.setEnabled(view.menu[i.key] === true);
        if (i.action === "restart") void item.setText(view.menu.restart ? "Restart" : "Restart (not available)");
      });
    },
  };
}

const PAGES: Record<WindowName, { title: string; width: number; height: number; page?: string }> = {
  dashboard: { title: "codeplant dashboard", width: 1200, height: 800 },
  settings: { title: "codeplant settings", width: 460, height: 520, page: "settings.html" },
  firstrun: { title: "Welcome to codeplant", width: 560, height: 520, page: "firstrun.html" },
};

export const tauriWindows: Windows = {
  open(name, url) {
    void (async () => {
      const existing = await WebviewWindow.getByLabel(name);
      if (existing) {
        await existing.show();
        await existing.setFocus();
        return;
      }
      const p = PAGES[name];
      new WebviewWindow(name, { url: url ?? p.page ?? "index.html", title: p.title, width: p.width, height: p.height });
    })();
  },
};

export const tauriNotifier: Notifier = {
  show(notice) {
    sendNotification({ title: notice.title, body: notice.body, ...(notice.sound ? { sound: "default" } : {}) });
  },
};
