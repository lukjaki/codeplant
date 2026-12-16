import type { CommandRunner } from "../sandbox/types.js";
import type { UsageLimit } from "./usage-limit.js";

export type StationName = "grill" | "reproduce" | "plan" | "implement" | "holdout" | "review" | "init";

export interface AgentRunRequest {
  station: StationName;
  /** Workspace root; the brief is at .codeplant/in/brief.md. */
  workspace: string;
  /** Read-only stations may only write to .codeplant/out/ (checked by codeplant afterwards). */
  readOnly: boolean;
  timeoutMs: number;
  budgetUsd?: number;
  /** Where to write the agent's raw stdout/stderr. */
  logPath: string;
  /** Runs the agent process: on the host, or inside the job's container. Defaults to the host. */
  runner?: CommandRunner;
  /** Model override for this station (e.g. a different model for Review). */
  model?: string;
  env?: Record<string, string>;
  /**
   * Called for each agent output message with its time and a short description of the action
   * ("running" when the driver cannot parse it). Set only with the flag `factory_activity` on.
   */
  onActivity?: (update: AgentActivity) => void;
}

export interface AgentActivity {
  /** ISO time of the message. */
  at: string;
  action: string;
}

export interface AgentRunResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  costUsd?: number;
  /**
   * Set when the agent reports that it could not work at all (authentication, quota, crash),
   * with its own message. codeplant escalates instead of retrying an agent that cannot run.
   */
  error?: string;
  /**
   * Set when the agent stopped because the account hit its usage limit. codeplant holds the job
   * until the reset time instead of escalating. `error` keeps the agent message as well.
   */
  usageLimit?: UsageLimit;
}

/**
 * Runs one station with one coding agent. Drivers only know how to start an agent
 * headlessly. Whatever the agent reports is logged but carries no meaning: codeplant
 * validates the output files itself (ADR-0005).
 */
export interface AgentDriver {
  readonly name: string;
  run(req: AgentRunRequest): Promise<AgentRunResult>;
}

/** The prompt every CLI driver passes; the real instructions live in the brief file. */
export function stationPrompt(station: StationName): string {
  return (
    `You are running as the "${station}" station of codeplant, an automated software factory. ` +
    `Read .codeplant/in/brief.md and follow it exactly. Write outputs only where the brief says.`
  );
}
