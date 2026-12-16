import type { ExecResult } from "../util/exec.js";

export interface RunOptions {
  /** Host path; must be inside the job's workspace. Sandboxes map it into the container. */
  cwd: string;
  timeoutMs?: number;
  env?: Record<string, string>;
  /** Run `cmd` through `sh -c` (recipe commands). */
  shell?: boolean;
  /**
   * Network policy for this command (per station, ADR-0012):
   * "none" = no network; "egress" = only the project's allowlisted hosts (via proxy);
   * "full" = unrestricted (local mode default).
   */
  network?: "none" | "egress" | "full";
  maxOutput?: number;
  /** Called for each stdout or stderr line as it arrives (see ExecOptions.onLine). */
  onLine?: (line: string) => void;
}

/** Runs commands for one job: on the host (local mode) or inside the job's container. */
export interface CommandRunner {
  readonly kind: "host" | "docker";
  run(cmd: string, args: string[], opts: RunOptions): Promise<ExecResult>;
}

export interface SandboxJob {
  id: string;
  /** Host path of the job's git worktree (bind-mounted at the same path inside containers). */
  workspace: string;
  /** Container image from the recipe; ignored by the host sandbox. */
  image?: string;
  /** Hosts the "egress" policy may reach. */
  egressAllowlist?: string[];
}

/** One isolated environment per job, alive across its stations (ADR-0012). */
export interface Sandbox {
  readonly kind: "host" | "docker";
  runnerFor(job: SandboxJob): Promise<CommandRunner>;
  /** Free the job's environment (waiting on humans, or finished). The worktree on the host stays. */
  release(jobId: string): Promise<void>;
  /** Environments that belong to no active job (for the watchdog). */
  orphans(activeJobIds: string[]): Promise<string[]>;
}
