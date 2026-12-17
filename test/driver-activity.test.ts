import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AcpDriver } from "../src/drivers/acp.js";
import { describeAcpUpdate, describeClaudeLine, describeCodexLine } from "../src/drivers/activity.js";
import { ClaudeCodeDriver } from "../src/drivers/claude-code.js";
import { CodexDriver } from "../src/drivers/codex.js";
import type { AgentActivity, AgentRunRequest } from "../src/drivers/types.js";
import { setFlag } from "../src/flags.js";
import type { CommandRunner, RunOptions } from "../src/sandbox/types.js";
import type { ExecResult } from "../src/util/exec.js";

const FAKE_AGENT = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");

function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "codeplant-driver-activity-"));
  mkdirSync(join(ws, ".codeplant", "in"), { recursive: true });
  mkdirSync(join(ws, ".codeplant", "out"), { recursive: true });
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, ".codeplant", "in", "brief.md"), "# Brief\nDo the plan.\n");
  return ws;
}

/** A runner that calls opts.onLine for each stdout line, then returns the whole stdout. */
class LineRunner implements CommandRunner {
  readonly kind = "host" as const;
  calls: { cmd: string; args: string[]; opts: RunOptions }[] = [];
  constructor(
    private readonly stdout = "",
    private readonly code = 0,
    private readonly stderr = "",
  ) {}
  async run(cmd: string, args: string[], opts: RunOptions): Promise<ExecResult> {
    this.calls.push({ cmd, args, opts });
    for (const line of this.stdout.split("\n")) if (line) opts.onLine?.(line);
    return { code: this.code, stdout: this.stdout, stderr: this.stderr, timedOut: false, durationMs: 1 };
  }
}

function request(ws: string, extra: Partial<AgentRunRequest> = {}): AgentRunRequest {
  return { station: "implement", workspace: ws, readOnly: false, timeoutMs: 10_000, logPath: join(ws, "logs", "agent.log"), ...extra };
}

const claudeToolUse = (name: string, input: Record<string, unknown>): string =>
  JSON.stringify({
    type: "assistant",
    message: { role: "assistant", content: [{ type: "text", text: "ok" }, { type: "tool_use", id: "tu1", name, input }] },
  });

const EDIT_LINE = claudeToolUse("Edit", { file_path: "src/verify.ts", old_string: "a", new_string: "b" });
const BASH_LINE = claudeToolUse("Bash", { command: "pnpm test", description: "Run tests" });
const CODEX_COMMAND = JSON.stringify({
  type: "item.started",
  item: { id: "item_1", type: "command_execution", command: "pnpm test", status: "in_progress" },
});
const ACP_TOOL_CALL = JSON.stringify({
  jsonrpc: "2.0",
  method: "session/update",
  params: { sessionId: "s", update: { sessionUpdate: "tool_call", toolCallId: "t1", title: "Edit src/verify.ts", kind: "edit" } },
});

describe("driver activity: describers", () => {
  it('AC-4 describeClaudeLine gives "editing src/verify.ts" for an Edit tool-use line', () => {
    expect(describeClaudeLine(EDIT_LINE)).toBe("editing src/verify.ts");
    expect(describeClaudeLine(claudeToolUse("Write", { file_path: "a.ts", content: "" }))).toBe("editing a.ts");
    expect(describeClaudeLine(claudeToolUse("Read", { file_path: "b.ts" }))).toBe("reading b.ts");
    expect(describeClaudeLine(claudeToolUse("Grep", { pattern: "x" }))).toBe("using Grep");
  });

  it('AC-5 describeClaudeLine gives "running pnpm test" for a Bash tool-use line', () => {
    expect(describeClaudeLine(BASH_LINE)).toBe("running pnpm test");
  });

  it("AC-7 describeCodexLine describes a command_execution event and describeAcpUpdate describes a tool_call update", () => {
    expect(describeCodexLine(CODEX_COMMAND)).toBe("running pnpm test");
    expect(
      describeCodexLine(JSON.stringify({ type: "item.completed", item: { type: "file_change", changes: [{ path: "src/a.ts", kind: "update" }] } })),
    ).toBe("editing src/a.ts");
    expect(describeCodexLine(JSON.stringify({ type: "turn.started" }))).toBe("codex turn.started");
    expect(describeAcpUpdate(ACP_TOOL_CALL)).toBe("Edit src/verify.ts");
    const noTitle = JSON.stringify({
      jsonrpc: "2.0",
      method: "session/update",
      params: { sessionId: "s", update: { sessionUpdate: "tool_call_update", toolCallId: "t1", kind: "execute" } },
    });
    expect(describeAcpUpdate(noTitle)).toBe("execute");
  });

  it('AC-8 every describer gives "running" for a line it cannot parse', () => {
    for (const line of ["not json", "{broken", "[]", '{"type":"system","subtype":"init"}', ""]) {
      expect(describeClaudeLine(line)).toBe("running");
      expect(describeAcpUpdate(line)).toBe("running");
    }
    expect(describeCodexLine("not json")).toBe("running");
    expect(describeCodexLine("{broken")).toBe("running");
    expect(describeAcpUpdate(JSON.stringify({ jsonrpc: "2.0", method: "session/update", params: { update: { sessionUpdate: "agent_message_chunk" } } }))).toBe(
      "running",
    );
  });
});

describe("driver activity: claude-code", () => {
  it("AC-1 with factory_activity on the claude command line has --output-format stream-json and --verbose", () => {
    setFlag("factory_activity", true);
    const args = new ClaudeCodeDriver().buildArgs(request("/tmp/ws"));
    expect(args.join(" ")).toContain("--output-format stream-json");
    expect(args).toContain("--verbose");
  });

  it("AC-2 with factory_activity off the claude command line has --output-format json and no stream-json", () => {
    const args = new ClaudeCodeDriver().buildArgs(request("/tmp/ws"));
    expect(args.join(" ")).toContain("--output-format json");
    expect(args.join(" ")).not.toContain("stream-json");
    expect(args).not.toContain("--verbose");
  });

  it("AC-3 a stream-json run gives the same cost, error and usage limit as the same result in JSON output", async () => {
    const now = () => new Date("2026-05-01T10:00:00Z");
    const cases = [
      { type: "result", subtype: "success", is_error: false, result: "Done.", total_cost_usd: 0.42, num_turns: 3 },
      { type: "result", subtype: "success", is_error: true, result: "Claude AI usage limit reached|1777633200", total_cost_usd: 0.01 },
      { type: "result", subtype: "error_during_execution", is_error: true, result: "Invalid API key", total_cost_usd: 0 },
    ];
    for (const result of cases) {
      const jsonRun = await new ClaudeCodeDriver({ now }).run(request(workspace(), { runner: new LineRunner(JSON.stringify(result)) }));
      setFlag("factory_activity", true);
      const stream = [JSON.stringify({ type: "system", subtype: "init" }), EDIT_LINE, JSON.stringify(result)].join("\n") + "\n";
      const streamRun = await new ClaudeCodeDriver({ now }).run(request(workspace(), { runner: new LineRunner(stream), onActivity: () => {} }));
      setFlag("factory_activity", false);
      expect(streamRun).toEqual(jsonRun);
    }
    expect((await new ClaudeCodeDriver({ now }).run(request(workspace(), { runner: new LineRunner(JSON.stringify(cases[0])) }))).costUsd).toBe(0.42);
  });

  it("AC-3 a stream-json run with no result message falls back to stderr", async () => {
    setFlag("factory_activity", true);
    const runner = new LineRunner('{"type":"system","subtype":"init"}\n', 1, "error: unknown option --bogus");
    const res = await new ClaudeCodeDriver().run(request(workspace(), { runner }));
    expect(res.error).toBe("error: unknown option --bogus");
    expect(res.costUsd).toBeUndefined();
  });

  it('AC-4 the claude-code driver reports "editing src/verify.ts" at the time of the line', async () => {
    setFlag("factory_activity", true);
    const seen: AgentActivity[] = [];
    const now = () => new Date("2026-05-01T10:00:20Z");
    await new ClaudeCodeDriver({ now }).run(request(workspace(), { runner: new LineRunner(EDIT_LINE + "\n"), onActivity: (u) => seen.push(u) }));
    expect(seen).toEqual([{ at: "2026-05-01T10:00:20.000Z", action: "editing src/verify.ts" }]);
  });

  it('AC-5 the claude-code driver reports "running pnpm test"', async () => {
    setFlag("factory_activity", true);
    const seen: AgentActivity[] = [];
    await new ClaudeCodeDriver().run(request(workspace(), { runner: new LineRunner(BASH_LINE + "\n"), onActivity: (u) => seen.push(u) }));
    expect(seen.map((u) => u.action)).toEqual(["running pnpm test"]);
  });

  it('AC-8 the claude-code driver counts an unparsable line as "running"', async () => {
    setFlag("factory_activity", true);
    const seen: AgentActivity[] = [];
    await new ClaudeCodeDriver().run(request(workspace(), { runner: new LineRunner("garbage\n" + EDIT_LINE + "\n"), onActivity: (u) => seen.push(u) }));
    expect(seen.map((u) => u.action)).toEqual(["running", "editing src/verify.ts"]);
    expect(Number.isNaN(Date.parse(seen[0]!.at))).toBe(false);
  });

  it("AC-2 with factory_activity off the claude-code driver passes no onLine and reports nothing", async () => {
    const seen: AgentActivity[] = [];
    const runner = new LineRunner(EDIT_LINE + "\n");
    await new ClaudeCodeDriver().run(request(workspace(), { runner, onActivity: (u) => seen.push(u) }));
    expect(runner.calls[0]!.opts.onLine).toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe("driver activity: codex", () => {
  it('AC-7 the codex driver reports a command_execution event as "running pnpm test"', async () => {
    setFlag("factory_activity", true);
    const seen: AgentActivity[] = [];
    await new CodexDriver().run(request(workspace(), { runner: new LineRunner(CODEX_COMMAND + "\n"), onActivity: (u) => seen.push(u) }));
    expect(seen.map((u) => u.action)).toEqual(["running pnpm test"]);
    expect(Number.isNaN(Date.parse(seen[0]!.at))).toBe(false);
  });

  it('AC-8 the codex driver counts a line that is not JSON as "running"', async () => {
    setFlag("factory_activity", true);
    const seen: AgentActivity[] = [];
    await new CodexDriver().run(request(workspace(), { runner: new LineRunner("warning: something\n"), onActivity: (u) => seen.push(u) }));
    expect(seen.map((u) => u.action)).toEqual(["running"]);
  });

  it("AC-7 with factory_activity off the codex driver passes no onLine", async () => {
    const runner = new LineRunner(CODEX_COMMAND + "\n");
    const seen: AgentActivity[] = [];
    await new CodexDriver().run(request(workspace(), { runner, onActivity: (u) => seen.push(u) }));
    expect(runner.calls[0]!.opts.onLine).toBeUndefined();
    expect(seen).toEqual([]);
  });
});

describe("driver activity: ACP", () => {
  const driver = new AcpDriver({ command: process.execPath, args: [FAKE_AGENT] });

  it("AC-7 the ACP driver reports the tool_call title from the fake agent", async () => {
    setFlag("factory_activity", true);
    const ws = workspace();
    const seen: AgentActivity[] = [];
    const res = await driver.run(request(ws, { onActivity: (u) => seen.push(u) }));
    expect(res.exitCode).toBe(0);
    expect(seen.map((u) => u.action)).toContain("Write plan.md");
    // AC-8: lines it cannot describe still count, as "running".
    expect(seen.filter((u) => u.action === "running").length).toBeGreaterThan(0);
    for (const u of seen) expect(Number.isNaN(Date.parse(u.at))).toBe(false);
  });

  it("AC-7 with factory_activity off the ACP driver reports nothing", async () => {
    const seen: AgentActivity[] = [];
    const res = await driver.run(request(workspace(), { onActivity: (u) => seen.push(u) }));
    expect(res.exitCode).toBe(0);
    expect(seen).toEqual([]);
  });
});
