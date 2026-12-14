export type StationName = "grill" | "plan" | "implement";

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
}

export interface AgentRunResult {
  exitCode: number | null;
  timedOut: boolean;
  durationMs: number;
  costUsd?: number;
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
