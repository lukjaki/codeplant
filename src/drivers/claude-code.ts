import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { exec } from "../util/exec.js";
import type { AgentDriver, AgentRunRequest, AgentRunResult } from "./types.js";

export interface ClaudeCodeOptions {
  command?: string;
  model?: string;
  implementAllowedTools?: string[];
}

const READ_ONLY_TOOLS = ["Read", "Glob", "Grep", "Write"];

/** Drives Claude Code headlessly: `claude -p <prompt> --output-format json …`. */
export class ClaudeCodeDriver implements AgentDriver {
  readonly name = "claude-code";

  constructor(private readonly opts: ClaudeCodeOptions = {}) {}

  buildArgs(req: AgentRunRequest): string[] {
    const prompt =
      `You are running as the "${req.station}" station of codeplant, an automated software factory. ` +
      `Read .codeplant/in/brief.md and follow it exactly. Write outputs only where the brief says.`;
    const tools = req.readOnly
      ? READ_ONLY_TOOLS
      : (this.opts.implementAllowedTools ?? ["Read", "Glob", "Grep", "Edit", "Write", "Bash"]);
    const args = ["-p", prompt, "--output-format", "json", "--permission-mode", req.readOnly ? "default" : "acceptEdits"];
    if (this.opts.model) args.push("--model", this.opts.model);
    if (req.budgetUsd) args.push("--max-budget-usd", String(req.budgetUsd));
    args.push("--allowedTools", tools.join(","));
    return args;
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const r = await exec(this.opts.command ?? "claude", this.buildArgs(req), {
      cwd: req.workspace,
      timeoutMs: req.timeoutMs,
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
