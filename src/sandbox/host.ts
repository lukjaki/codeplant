import { exec, type ExecResult } from "../util/exec.js";
import type { CommandRunner, RunOptions, Sandbox, SandboxJob } from "./types.js";

/** Runs commands directly on the host (local mode). The network policy is not enforced here. */
export class HostRunner implements CommandRunner {
  readonly kind = "host" as const;

  run(cmd: string, args: string[], opts: RunOptions): Promise<ExecResult> {
    const env = opts.env ? { ...process.env, ...opts.env } : process.env;
    const common = { cwd: opts.cwd, timeoutMs: opts.timeoutMs, env, maxOutput: opts.maxOutput, ...(opts.onLine ? { onLine: opts.onLine } : {}) };
    // `shell`: run `cmd` through `sh -c`; extra args become the script's positional parameters ($1…).
    if (opts.shell) return exec("sh", ["-c", cmd, "sh", ...args], common);
    return exec(cmd, args, common);
  }
}

/** The host "sandbox": no isolation, one shared HostRunner, nothing to release. */
export class HostSandbox implements Sandbox {
  readonly kind = "host" as const;
  private readonly runner = new HostRunner();

  async runnerFor(_job: SandboxJob): Promise<CommandRunner> {
    return this.runner;
  }

  async release(_jobId: string): Promise<void> {}

  async orphans(_activeJobIds: string[]): Promise<string[]> {
    return [];
  }
}
