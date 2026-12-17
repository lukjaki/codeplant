import { mkdirSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import { isOn } from "../flags.js";
import { HostRunner } from "../sandbox/host.js";
import { activityOnLine, describeClaudeLine } from "./activity.js";
import { stationPrompt, type AgentDriver, type AgentRunRequest, type AgentRunResult } from "./types.js";
import { parseUsageLimit } from "./usage-limit.js";

export interface ClaudeCodeOptions {
  command?: string;
  model?: string;
  implementAllowedTools?: string[];
  /** The current time, to read a usage-limit reset time (tests fix it). */
  now?: () => Date;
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
    if (isOn("factory_activity")) {
      // stream-json prints one message per line, so codeplant sees the agent work as it happens.
      args[3] = "stream-json";
      args.push("--verbose");
    }
    const model = req.model ?? this.opts.model;
    if (model) args.push("--model", model);
    if (req.budgetUsd) args.push("--max-budget-usd", String(req.budgetUsd));
    args.push("--allowedTools", tools.join(","));
    return args;
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const runner = req.runner ?? new HostRunner();
    const stream = isOn("factory_activity");
    const onActivity = stream ? req.onActivity : undefined;
    const now = this.opts.now ?? (() => new Date());
    const r = await runner.run(this.opts.command ?? "claude", this.buildArgs(req), {
      cwd: req.workspace,
      timeoutMs: req.timeoutMs,
      env: req.env,
      ...(onActivity ? { onLine: activityOnLine(onActivity, describeClaudeLine, now) } : {}),
    });
    mkdirSync(dirname(req.logPath), { recursive: true });
    writeFileSync(req.logPath, `# exit ${r.code}${r.timedOut ? " (timed out)" : ""}\n## stdout\n${r.stdout}\n## stderr\n${r.stderr}\n`);
    let costUsd: number | undefined;
    let error: string | undefined;
    try {
      const parsed = (stream ? lastResultMessage(r.stdout) : JSON.parse(r.stdout)) as { total_cost_usd?: number; is_error?: boolean; result?: string; num_turns?: number };
      if (typeof parsed.total_cost_usd === "number") costUsd = parsed.total_cost_usd;
      if (parsed.is_error && typeof parsed.result === "string") error = parsed.result;
    } catch {
      // Not JSON: the CLI failed before it could report (bad flags, missing binary, crash).
      if (r.code !== 0 && !r.timedOut) error = (r.stderr || r.stdout).trim().slice(0, 500) || `exited with code ${r.code}`;
    }
    const usageLimit = error ? parseUsageLimit(error, this.opts.now?.() ?? new Date()) : undefined;
    return { exitCode: r.code, timedOut: r.timedOut, durationMs: r.durationMs, costUsd, ...(error ? { error } : {}), ...(usageLimit ? { usageLimit } : {}) };
  }
}

/** The last stream-json message of type result. Throws when there is none, like JSON.parse on bad output. */
function lastResultMessage(stdout: string): unknown {
  const lines = stdout.split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i]!.trim();
    if (!line.startsWith("{")) continue;
    let msg: unknown;
    try {
      msg = JSON.parse(line);
    } catch {
      continue;
    }
    if (typeof msg === "object" && msg !== null && (msg as { type?: unknown }).type === "result") return msg;
  }
  throw new Error("no stream-json result message");
}
