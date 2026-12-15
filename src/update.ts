import { createHash } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join, relative, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { RESTART_EXIT_CODE } from "./supervise.js";

/** What the running code is: the package version plus a hash of the code files. */
export interface Fingerprint {
  version: string;
  hash: string;
}

/** The update state of one long-running process. */
export interface ProcessStatus {
  restart_needed: boolean;
  start: Fingerprint | null;
  current: Fingerprint | null;
}

/** The `run` process status, as stored in `<data_dir>/run-status.json`. */
export interface RunStatus extends ProcessStatus {
  updated_at: string;
}

export const CHECK_INTERVAL_MS = 60_000;
export const RUN_STATUS_FILE = "run-status.json";

/** The directory the running code comes from: `dist/`, or `src/` under `pnpm dev`. */
export const CODE_DIR = dirname(fileURLToPath(import.meta.url));

function codeFiles(dir: string): string[] {
  const out: string[] = [];
  const walk = (d: string) => {
    for (const e of readdirSync(d, { withFileTypes: true })) {
      const p = join(d, e.name);
      if (e.isDirectory()) walk(p);
      else if (e.isFile() && /\.(js|ts)$/.test(e.name)) out.push(relative(dir, p).split(sep).join("/"));
    }
  };
  walk(dir);
  return out.sort();
}

function packageVersion(dir: string): string {
  for (let d = dir; ; d = dirname(d)) {
    const file = join(d, "package.json");
    if (existsSync(file)) {
      const pkg: unknown = JSON.parse(readFileSync(file, "utf8"));
      const v = pkg && typeof pkg === "object" && "version" in pkg ? pkg.version : undefined;
      return typeof v === "string" ? v : "unknown";
    }
    if (dirname(d) === d) return "unknown";
  }
}

/** Hashes only relative paths and contents, so new modification times do not change the fingerprint. */
export function computeFingerprint(dir: string = CODE_DIR): Fingerprint {
  const h = createHash("sha256");
  for (const f of codeFiles(dir)) {
    h.update(f).update("\0").update(readFileSync(join(dir, f))).update("\0");
  }
  return { version: packageVersion(dir), hash: h.digest("hex") };
}

const sameFingerprint = (a: Fingerprint, b: Fingerprint) => a.version === b.version && a.hash === b.hash;
const describe = (f: Fingerprint) => `${f.version} (${f.hash.slice(0, 8)})`;

export interface UpdateCheckerOptions {
  dir?: string;
  log: (m: string) => void;
  /** Called one time, at the first change found. */
  onUpdate?: (checker: UpdateChecker) => void;
  intervalMs?: number;
}

/** Compares the code on disk with the code at start, every 60 seconds, and warns one time. */
export class UpdateChecker {
  readonly start: Fingerprint;
  current: Fingerprint;
  updated = false;
  private timer: NodeJS.Timeout | null = null;
  private readonly dir: string;

  constructor(private readonly opts: UpdateCheckerOptions) {
    this.dir = opts.dir ?? CODE_DIR;
    this.start = computeFingerprint(this.dir);
    this.current = this.start;
  }

  /** Returns true when the code changed since start. */
  check(): boolean {
    let now: Fingerprint;
    try {
      now = computeFingerprint(this.dir);
    } catch {
      return this.updated; // a build can remove files while we read them; try again next time
    }
    if (this.updated || sameFingerprint(now, this.start)) return this.updated;
    this.current = now;
    this.updated = true;
    this.opts.log(
      `codeplant: the installed code changed from ${describe(this.start)} to ${describe(now)}. Restart this process to run the new code.`,
    );
    this.opts.onUpdate?.(this);
    return true;
  }

  startTimer(): this {
    this.timer ??= setInterval(() => this.check(), this.opts.intervalMs ?? CHECK_INTERVAL_MS);
    this.timer.unref();
    return this;
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  status(): ProcessStatus {
    return { restart_needed: this.updated, start: this.start, current: this.current };
  }
}

export type LongCommand = "run" | "serve" | "dashboard";

/** `run --once` exits on its own and gets no checker. */
export function wantsChecker(command: LongCommand, opts: { once?: boolean } = {}): boolean {
  return !(command === "run" && opts.once);
}

export function writeRunStatus(dataDir: string, status: ProcessStatus): void {
  mkdirSync(dataDir, { recursive: true });
  const file = join(dataDir, RUN_STATUS_FILE);
  const body: RunStatus = { ...status, updated_at: new Date().toISOString() };
  writeFileSync(`${file}.tmp`, JSON.stringify(body, null, 2));
  renameSync(`${file}.tmp`, file);
}

export function readRunStatus(dataDir: string): RunStatus | null {
  const file = join(dataDir, RUN_STATUS_FILE);
  if (!existsSync(file)) return null;
  try {
    return JSON.parse(readFileSync(file, "utf8")) as RunStatus;
  } catch {
    return null;
  }
}

export interface StartUpdateCheckOptions {
  command: LongCommand;
  log: (m: string) => void;
  restartOnUpdate: boolean;
  /** Exit the process with this code (the CLI closes the store first). */
  exit: (code: number) => void;
  /** `run` and `serve`: the engine to drain before a restart. */
  engine?: { drainForRestart(onDrained: () => void): void };
  /** `run`: where to write the status file. */
  dataDir?: string;
  dir?: string;
  intervalMs?: number;
}

/**
 * The per-command update action. `run` records its status in data_dir. With `--restart-on-update`,
 * `dashboard` exits at once with RESTART_EXIT_CODE; `run` and `serve` let station runs in progress
 * finish first.
 */
export function startUpdateCheck(o: StartUpdateCheckOptions): UpdateChecker {
  const checker = new UpdateChecker({
    dir: o.dir,
    log: o.log,
    intervalMs: o.intervalMs,
    onUpdate: (c) => {
      if (o.command === "run" && o.dataDir) writeRunStatus(o.dataDir, c.status());
      if (!o.restartOnUpdate) return;
      if (o.command === "dashboard" || !o.engine) return o.exit(RESTART_EXIT_CODE);
      o.log("codeplant: no new station runs start; restarting when the station runs in progress finish");
      o.engine.drainForRestart(() => o.exit(RESTART_EXIT_CODE));
    },
  });
  if (o.command === "run" && o.dataDir) writeRunStatus(o.dataDir, checker.status());
  return checker.startTimer();
}
