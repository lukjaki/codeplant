import { access, constants, mkdir, readFile, writeFile } from "node:fs/promises";
import type { ChildHandle, Clock, Fs, Http, HttpResponse, Shell, ShellResult, SpawnOptions, Spawner } from "../desktop/src/ports.js";

/** A shell that answers each command line from a table; unknown commands fail with code 127. */
export class FakeShell implements Shell {
  /** Each call records the PATH that setPath gave the shell, or "" before any setPath. */
  readonly calls: { command: string; args: string[]; path: string }[] = [];
  path = "";
  constructor(private readonly answer: (command: string, args: string[]) => ShellResult | undefined) {}
  setPath(path: string): void {
    this.path = path;
  }
  async run(command: string, args: string[]): Promise<ShellResult> {
    this.calls.push({ command, args, path: this.path });
    return this.answer(command, args) ?? { code: 127, stdout: "", stderr: "not found" };
  }
}

/** An in-memory file system. Files listed in `executables` are executable. */
export class FakeFs implements Fs {
  readonly files = new Map<string, string>();
  readonly executables = new Set<string>();
  readonly dirs = new Set<string>();
  readonly writes: string[] = [];
  async exists(path: string): Promise<boolean> {
    return this.files.has(path) || this.executables.has(path) || this.dirs.has(path);
  }
  async isExecutable(path: string): Promise<boolean> {
    return this.executables.has(path);
  }
  async readText(path: string): Promise<string> {
    const text = this.files.get(path);
    if (text === undefined) throw new Error(`ENOENT: ${path}`);
    return text;
  }
  async writeText(path: string, text: string): Promise<void> {
    this.writes.push(path);
    this.files.set(path, text);
  }
  async createText(path: string, text: string): Promise<void> {
    if (await this.exists(path)) throw new Error(`EEXIST: ${path}`);
    await this.writeText(path, text);
  }
  async mkdir(path: string): Promise<void> {
    this.dirs.add(path);
  }
}

/** A clock that only moves when a test (or a sleep) moves it. sleep() resolves at once. */
export class FakeClock implements Clock {
  constructor(public time = 0) {}
  now(): number {
    return this.time;
  }
  async sleep(ms: number): Promise<void> {
    this.time += ms;
  }
}

/** HTTP that answers /healthz from a switch the test controls. */
export class FakeHttp implements Http {
  healthy = false;
  /** When set, the factory becomes healthy after this many /healthz calls. */
  healthyAfter: number | undefined;
  /** When set, the factory becomes unhealthy after this many /healthz calls. */
  unhealthyAfter: number | undefined;
  /** When set, the answer to GET /api/jobs. */
  jobs: HttpResponse | undefined;
  readonly urls: string[] = [];
  async getJson(url: string): Promise<HttpResponse> {
    this.urls.push(url);
    if (url.endsWith("/healthz")) {
      if (this.healthyAfter !== undefined && --this.healthyAfter <= 0) {
        this.healthyAfter = undefined;
        this.healthy = true;
      }
      if (this.unhealthyAfter !== undefined && --this.unhealthyAfter < 0) {
        this.unhealthyAfter = undefined;
        this.healthy = false;
      }
      if (this.healthy) return { status: 200, body: { ok: true } };
      throw new Error("ECONNREFUSED");
    }
    if (url.endsWith("/api/jobs") && this.jobs) return this.jobs;
    return { status: 404, body: { error: "not found" } };
  }
}

export class FakeChild implements ChildHandle {
  readonly signals: string[] = [];
  private exitListeners: ((code: number | null) => void)[] = [];
  exited = false;
  private exitCode: number | null = null;
  kill(signal: "SIGTERM"): void {
    this.signals.push(signal);
  }
  /** A listener added after the exit hears about it at once, as with a real process handle. */
  onExit(listener: (code: number | null) => void): void {
    if (this.exited) listener(this.exitCode);
    else this.exitListeners.push(listener);
  }
  /** Test helper: the child process ends. */
  exit(code: number | null = 0): void {
    this.exited = true;
    this.exitCode = code;
    for (const l of this.exitListeners) l(code);
  }
}

export class FakeSpawner implements Spawner {
  readonly spawned: { command: string; args: string[]; options: SpawnOptions; child: FakeChild }[] = [];
  /** Called after each spawn, e.g. to make the fake factory healthy. */
  onSpawn: ((child: FakeChild) => void) | undefined;
  spawn(command: string, args: string[], options: SpawnOptions): ChildHandle {
    const child = new FakeChild();
    this.spawned.push({ command, args, options, child });
    this.onSpawn?.(child);
    return child;
  }
  /** Every signal sent to any child. */
  get signals(): string[] {
    return this.spawned.flatMap((s) => s.child.signals);
  }
}

/** The real file system through the Fs port, for tests that use temporary folders. */
export const nodeFs: Fs = {
  exists: (path) => access(path).then(() => true, () => false),
  isExecutable: (path) => access(path, constants.X_OK).then(() => true, () => false),
  readText: (path) => readFile(path, "utf8"),
  writeText: (path, text) => writeFile(path, text),
  createText: (path, text) => writeFile(path, text, { flag: "wx" }),
  mkdir: (path) => mkdir(path, { recursive: true }).then(() => undefined),
};
