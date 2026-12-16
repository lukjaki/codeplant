import { spawn } from "node:child_process";
import { StringDecoder } from "node:string_decoder";

export interface ExecResult {
  code: number | null;
  stdout: string;
  stderr: string;
  timedOut: boolean;
  durationMs: number;
  /** The same value as `code`. Set only when the caller passes `onLine`. */
  exitCode?: number | null;
}

export interface ExecOptions {
  cwd: string;
  timeoutMs?: number;
  env?: NodeJS.ProcessEnv;
  /** Run `cmd` through the shell (for recipe commands). */
  shell?: boolean;
  /** Keep at most this many characters of each stream (the tail). */
  maxOutput?: number;
  /**
   * Called once for each complete stdout or stderr line as it arrives (without the newline),
   * and once for a trailing partial line when the process closes. Errors it throws are ignored.
   */
  onLine?: (line: string) => void;
}

/** Run a process, capturing output. Never rejects because of a non-zero exit. */
export function exec(cmd: string, args: string[], opts: ExecOptions): Promise<ExecResult> {
  const max = opts.maxOutput ?? 2_000_000;
  const started = Date.now();
  return new Promise((resolvePromise, reject) => {
    const child = spawn(cmd, args, {
      cwd: opts.cwd,
      env: opts.env ?? process.env,
      shell: opts.shell ?? false,
      stdio: ["ignore", "pipe", "pipe"],
    });
    let stdout = "";
    let stderr = "";
    let timedOut = false;
    const append = (buf: string, chunk: Buffer) => {
      const next = buf + chunk.toString("utf8");
      return next.length > max ? next.slice(next.length - max) : next;
    };
    child.stdout.on("data", (c: Buffer) => (stdout = append(stdout, c)));
    child.stderr.on("data", (c: Buffer) => (stderr = append(stderr, c)));
    // `lastLineAt` is the clock time of the latest onLine call; the promise resolves strictly later.
    let lastLineAt = -Infinity;
    const onLine = opts.onLine;
    const timedOnLine = onLine
      ? (line: string) => {
          try {
            onLine(line);
          } finally {
            lastLineAt = Date.now();
          }
        }
      : undefined;
    const flushLines = timedOnLine ? [lineSplitter(child.stdout, timedOnLine), lineSplitter(child.stderr, timedOnLine)] : [];
    let timer: NodeJS.Timeout | undefined;
    if (opts.timeoutMs) {
      timer = setTimeout(() => {
        timedOut = true;
        child.kill("SIGTERM");
        setTimeout(() => child.kill("SIGKILL"), 5_000).unref();
      }, opts.timeoutMs);
    }
    child.on("error", (err) => {
      if (timer) clearTimeout(timer);
      reject(err);
    });
    child.on("close", (code) => {
      if (timer) clearTimeout(timer);
      for (const flush of flushLines) flush();
      // A caller sees every line callback happen before the command ends, also on a millisecond clock.
      const finish = () => {
        if (Date.now() <= lastLineAt) return void setTimeout(finish, 1);
        const result: ExecResult = { code, stdout, stderr, timedOut, durationMs: Date.now() - started };
        if (onLine) result.exitCode = code;
        resolvePromise(result);
      };
      finish();
    });
  });
}

/** Calls `onLine` for each complete line of `stream`; the returned function emits the trailing partial line. */
function lineSplitter(stream: NodeJS.ReadableStream, onLine: (line: string) => void): () => void {
  const decoder = new StringDecoder("utf8");
  let pending = "";
  const emit = (line: string) => {
    try {
      onLine(line.endsWith("\r") ? line.slice(0, -1) : line);
    } catch {
      // A failing callback must not change the command result.
    }
  };
  stream.on("data", (c: Buffer) => {
    pending += decoder.write(c);
    let nl = pending.indexOf("\n");
    while (nl !== -1) {
      emit(pending.slice(0, nl));
      pending = pending.slice(nl + 1);
      nl = pending.indexOf("\n");
    }
  });
  return () => {
    pending += decoder.end();
    if (pending.length) emit(pending);
    pending = "";
  };
}

/** Run git and return trimmed stdout; throws with stderr on failure. */
export async function git(cwd: string, ...args: string[]): Promise<string> {
  const r = await exec("git", args, { cwd });
  if (r.code !== 0) throw new Error(`git ${args.join(" ")} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
  return r.stdout.trim();
}

export function tail(text: string, lines: number): string {
  const all = text.split("\n");
  return all.slice(Math.max(0, all.length - lines)).join("\n");
}
