import { type ChildProcess, spawn } from "node:child_process";
import type { EventEmitter } from "node:events";

/** A child exits with this code to ask the parent for a restart on the new code. */
export const RESTART_EXIT_CODE = 75;
/** Set in the child's environment so the child does the real work instead of supervising. */
export const CHILD_ENV = "CODEPLANT_SUPERVISED_CHILD";

/** Only `--restart-on-update` starts a parent process, and never inside the child. */
export function shouldSupervise(opts: { restartOnUpdate?: boolean }, env: NodeJS.ProcessEnv = process.env): boolean {
  return !!opts.restartOnUpdate && env[CHILD_ENV] !== "1";
}

export interface SuperviseOptions {
  command?: string;
  args?: string[];
  env?: NodeJS.ProcessEnv;
  log?: (m: string) => void;
  /** Where SIGINT and SIGTERM come from (defaults to this process). */
  signals?: EventEmitter;
  /** Called with each new child (tests use it). */
  onChild?: (child: ChildProcess) => void;
}

const SIGNALS = ["SIGINT", "SIGTERM"] as const;
const SIGNAL_NUMBERS: Record<string, number> = { SIGINT: 2, SIGTERM: 15, SIGKILL: 9, SIGHUP: 1 };

/**
 * The parent process for `--restart-on-update`: it runs the same command in a child, starts a new
 * child when the child exits with RESTART_EXIT_CODE, and otherwise resolves with the child's exit code.
 */
export function supervise(opts: SuperviseOptions = {}): Promise<number> {
  const command = opts.command ?? process.execPath;
  const args = opts.args ?? [...process.execArgv, ...process.argv.slice(1)];
  const env = { ...(opts.env ?? process.env), [CHILD_ENV]: "1" };
  const signals = opts.signals ?? process;
  const log = opts.log ?? (() => {});
  let child: ChildProcess | null = null;
  const forward = (sig: NodeJS.Signals) => () => void child?.kill(sig);
  const handlers = SIGNALS.map((sig) => [sig, forward(sig)] as const);
  for (const [sig, h] of handlers) signals.on(sig, h);

  return new Promise<number>((resolve) => {
    const startChild = () => {
      const c = spawn(command, args, { stdio: "inherit", env });
      child = c;
      opts.onChild?.(c);
      c.on("exit", (code, signal) => {
        if (code === RESTART_EXIT_CODE) {
          log("codeplant: restarting on the new code");
          return startChild();
        }
        for (const [sig, h] of handlers) signals.off(sig, h);
        resolve(code ?? 128 + (signal ? (SIGNAL_NUMBERS[signal] ?? 0) : 1));
      });
    };
    startChild();
  });
}
