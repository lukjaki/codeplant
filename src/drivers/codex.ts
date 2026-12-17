import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { isOn } from "../flags.js";
import { HostRunner } from "../sandbox/host.js";
import { activityOnLine, describeCodexLine } from "./activity.js";
import { stationPrompt, type AgentDriver, type AgentRunRequest, type AgentRunResult } from "./types.js";

export interface CodexOptions {
  command?: string;
  model?: string;
}

/** Name of the permission profile codeplant defines for read-only stations (via `-c`). */
export const READ_ONLY_PROFILE = "codeplant_readonly";

/**
 * Arguments for `codex exec` (Codex CLI ≥ 0.16x, flags checked against `codex exec --help`).
 *
 * Read-only stations cannot use `--sandbox read-only`: it forbids every write, including the
 * agent's own outputs, and `--add-dir` is ignored in that mode. Instead they get a custom
 * permission profile: the whole filesystem readable, only `<workspace>/.codeplant/out` writable.
 * Implement runs with `--sandbox workspace-write`. `codex exec` never asks for approval.
 */
export function buildArgs(req: AgentRunRequest, opts: CodexOptions = {}): string[] {
  const args = ["exec", "--json", "--color", "never", "--skip-git-repo-check", "--cd", req.workspace];
  const model = req.model ?? opts.model;
  if (model) args.push("--model", model);
  if (req.readOnly) {
    const out = join(req.workspace, ".codeplant", "out");
    args.push(
      "-c",
      `default_permissions=${JSON.stringify(READ_ONLY_PROFILE)}`,
      "-c",
      `permissions.${READ_ONLY_PROFILE}.filesystem={":root"="read", ${JSON.stringify(out)}="write"}`,
    );
  } else {
    args.push("--sandbox", "workspace-write");
  }
  args.push("--", stationPrompt(req.station));
  return args;
}

interface CodexUsage {
  inputTokens: number;
  cachedInputTokens: number;
  outputTokens: number;
}

/** Pull token usage (and cost, if a future version reports it) out of the `--json` event stream. */
export function parseEvents(stdout: string): { usage?: CodexUsage; costUsd?: number } {
  let usage: CodexUsage | undefined;
  let costUsd: number | undefined;
  for (const line of stdout.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("{")) continue;
    let ev: Record<string, unknown>;
    try {
      ev = JSON.parse(trimmed) as Record<string, unknown>;
    } catch {
      continue;
    }
    const u = ev.usage as Record<string, unknown> | undefined;
    if (ev.type === "turn.completed" && u && typeof u === "object") {
      usage ??= { inputTokens: 0, cachedInputTokens: 0, outputTokens: 0 };
      usage.inputTokens += num(u.input_tokens);
      usage.cachedInputTokens += num(u.cached_input_tokens);
      usage.outputTokens += num(u.output_tokens);
    }
    for (const key of ["total_cost_usd", "cost_usd"]) {
      const v = ev[key] ?? (u && typeof u === "object" ? u[key] : undefined);
      if (typeof v === "number") costUsd = (costUsd ?? 0) + v;
    }
  }
  return { usage, costUsd };
}

function num(v: unknown): number {
  return typeof v === "number" && Number.isFinite(v) ? v : 0;
}

/** Drives the OpenAI Codex CLI headlessly: `codex exec --json … -- <prompt>`. */
export class CodexDriver implements AgentDriver {
  readonly name = "codex";

  constructor(private readonly opts: CodexOptions = {}) {}

  buildArgs(req: AgentRunRequest): string[] {
    return buildArgs(req, this.opts);
  }

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    const runner = req.runner ?? new HostRunner();
    const onActivity = isOn("factory_activity") ? req.onActivity : undefined;
    const r = await runner.run(this.opts.command ?? "codex", this.buildArgs(req), {
      cwd: req.workspace,
      timeoutMs: req.timeoutMs,
      env: req.env,
      ...(onActivity ? { onLine: activityOnLine(onActivity, describeCodexLine) } : {}),
    });
    const { usage, costUsd } = parseEvents(r.stdout);
    mkdirSync(dirname(req.logPath), { recursive: true });
    const usageLine = usage
      ? `# tokens: input ${usage.inputTokens} (cached ${usage.cachedInputTokens}), output ${usage.outputTokens}\n`
      : "";
    writeFileSync(
      req.logPath,
      `# exit ${r.code}${r.timedOut ? " (timed out)" : ""}\n${usageLine}## stdout\n${r.stdout}\n## stderr\n${r.stderr}\n`,
    );
    return { exitCode: r.code, timedOut: r.timedOut, durationMs: r.durationMs, costUsd };
  }
}
