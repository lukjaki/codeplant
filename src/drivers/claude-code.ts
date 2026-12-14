import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { HostRunner } from "../sandbox/host.js";
import { stationPrompt, type AgentDriver, type AgentRunRequest, type AgentRunResult } from "./types.js";

export interface ClaudeCodeOptions {
  command?: string;
  model?: string;
  implementAllowedTools?: string[];
}

const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "Write"];
const DEFAULT_IMPLEMENT_TOOLS = ["Read", "Glob", "Grep", "Edit", "Write", "Bash"];

/** Drives Claude Code headlessly: `claude -p <prompt> --output-format json …`. */
export class ClaudeCodeDriver implements AgentDriver {
  readonly name = "claude-code";

  constructor(private readonly opts: ClaudeCodeOptions = {}) {}

  buildArgs(req: AgentRunRequest): string[] {
    const tools = req.readOnly ? READ_ONLY_TOOLS : (this.opts.implementAllowedTools ?? DEFAULT_IMPLEMENT_TOOLS);
    const args = [
      "-p",
      stationPrompt(req.station),
      "--output-format",
      "json",
      "--permission-mode",
      req.readOnly ? "default" : "acceptEdits",
    ];
    const model = req.model ?? this.opts.model;
    if (model) args.push("--model", model);
    if (req.budgetUsd) args.push("--max-budget-usd", String(req.budgetUsd));
    args.push("--allowedTools", tools.join(","));
    return args;
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const runner = req.runner ?? new HostRunner();
    const r = await runner.run(this.opts.command ?? "claude", this.buildArgs(req), {
      cwd: req.workspace,
      timeoutMs: req.timeoutMs,
      env: req.env,
    });
    mkdirSync(dirname(req.logPath), { recursive: true });
    writeFileSync(req.logPath, `# exit ${r.code}${r.timedOut ? " (timed out)" : ""}\n## stdout\n${r.stdout}\n## stderr\n${r.stderr}\n`);
    let costUsd: number | undefined;
    try {
      const parsed = JSON.parse(r.stdout) as { total_cost_usd?: number };
      if (typeof parsed.total_cost_usd === "number") costUsd = parsed.total_cost_usd;
    } catch {
      // Output is informational only.
    }
    return { exitCode: r.code, timedOut: r.timedOut, durationMs: r.durationMs, costUsd };
  }
}
