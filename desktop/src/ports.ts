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
  /** Creates the folder and its parents. */
  mkdir(path: string): Promise<void>;
}

export interface Clock {
  now(): number;
  sleep(ms: number): Promise<void>;
}
