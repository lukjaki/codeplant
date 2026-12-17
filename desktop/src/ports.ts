/**
 * The small interfaces the desktop logic uses instead of Tauri or Node APIs.
 * The Tauri app passes adapters over its plugins; tests pass fakes (test/desktop-fakes.ts).
 */

export interface ShellResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Runs a command to completion. */
export interface Shell {
  run(command: string, args: string[]): Promise<ShellResult>;
  /** Sets the PATH for later run() calls, so CLI commands see the login shell PATH (D7). */
  setPath?(path: string): void;
}

export interface SpawnOptions {
  env: Record<string, string>;
}

/** A long-running child process. */
export interface ChildHandle {
  kill(signal: "SIGTERM"): void;
  /** Called once when the child exits. */
  onExit(listener: (code: number | null) => void): void;
}

export interface Spawner {
  spawn(command: string, args: string[], options: SpawnOptions): ChildHandle;
}

export interface HttpResponse {
  status: number;
  body: unknown;
}

/** GET a URL and parse the body as JSON. Rejects when the server does not answer. */
export interface Http {
  getJson(url: string): Promise<HttpResponse>;
}

export interface Fs {
  exists(path: string): Promise<boolean>;
  isExecutable(path: string): Promise<boolean>;
  readText(path: string): Promise<string>;
  writeText(path: string, text: string): Promise<void>;
  /** Writes a new file. Rejects, and writes nothing, when the file already exists. */
  createText(path: string, text: string): Promise<void>;
  /** Creates the folder and its parents. */
  mkdir(path: string): Promise<void>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}

/** The menu-bar icon and its menu. */
export interface TrayView {
  /** Shows the running state and the waiting count. */
  render(view: { title: string; tooltip: string; menu: import("./menu.js").MenuState }): void;
}

export type WindowName = "dashboard" | "settings" | "firstrun";

export interface Windows {
  /** Opens the local window, or brings it to the front. */
  open(name: WindowName, server?: string, jobId?: string): void;
  openExternal?(url: string): void;
}

export interface Notifier {
  show(notice: import("./notify.js").Notice): void;
}
