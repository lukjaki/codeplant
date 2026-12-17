import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AcpDriver } from "../src/drivers/acp.js";
import { ClaudeCodeDriver } from "../src/drivers/claude-code.js";
import { buildArgs as codexArgs, CodexDriver, parseEvents, READ_ONLY_PROFILE } from "../src/drivers/codex.js";
import { createDriver } from "../src/drivers/registry.js";
import type { AgentRunRequest } from "../src/drivers/types.js";
import { parseUsageLimit } from "../src/drivers/usage-limit.js";
import { HostRunner, HostSandbox } from "../src/sandbox/host.js";
import type { CommandRunner, RunOptions } from "../src/sandbox/types.js";
import type { ExecResult } from "../src/util/exec.js";

const FAKE_AGENT = join(dirname(fileURLToPath(import.meta.url)), "fixtures", "fake-acp-agent.mjs");

function workspace(): string {
  const ws = mkdtempSync(join(tmpdir(), "codeplant-drivers-"));
  mkdirSync(join(ws, ".codeplant", "in"), { recursive: true });
  mkdirSync(join(ws, ".codeplant", "out"), { recursive: true });
  mkdirSync(join(ws, "src"), { recursive: true });
  writeFileSync(join(ws, ".codeplant", "in", "brief.md"), "# Brief\nDo the plan.\n");
  return ws;
}

class FakeRunner implements CommandRunner {
  readonly kind = "host" as const;
  calls: { cmd: string; args: string[]; opts: RunOptions }[] = [];
  constructor(private readonly stdout = "") {}
  async run(cmd: string, args: string[], opts: RunOptions): Promise<ExecResult> {
    this.calls.push({ cmd, args, opts });
    return { code: 0, stdout: this.stdout, stderr: "", timedOut: false, durationMs: 1 };
  }
}

describe("drivers: host runner", () => {
  const runner = new HostRunner();
  it("runs shell commands through sh with positional args", async () => {
    const r = await runner.run('echo "$1-$2" && pwd', ["a", "b"], { cwd: tmpdir(), shell: true });
    expect(r.code).toBe(0);
    expect(r.stdout.split("\n")[0]).toBe("a-b");
  });
  it("merges env over process.env", async () => {
    const r = await runner.run("sh", ["-c", 'echo "$CP_TEST_VAR:${PATH:+haspath}"'], {
      cwd: tmpdir(),
      env: { CP_TEST_VAR: "x" },
    });
    expect(r.stdout.trim()).toBe("x:haspath");
  });
  it("times out", async () => {
    const r = await runner.run("sleep 5", [], { cwd: tmpdir(), shell: true, timeoutMs: 100 });
    expect(r.timedOut).toBe(true);
    expect(r.durationMs).toBeLessThan(4000);
  });
  it("host sandbox hands out a host runner", async () => {
    const sb = new HostSandbox();
    expect((await sb.runnerFor({ id: "1", workspace: tmpdir() })).kind).toBe("host");
    expect(await sb.orphans(["1"])).toEqual([]);
    await sb.release("1");
  });
});

describe("drivers: claude-code", () => {
  it("runs through the injected runner with env and the request model", async () => {
    const ws = workspace();
    const runner = new FakeRunner(JSON.stringify({ type: "result", total_cost_usd: 0.42 }));
    const driver = new ClaudeCodeDriver({ command: "my-claude", model: "default-model" });
    const res = await driver.run({
      station: "plan",
      workspace: ws,
      readOnly: true,
      timeoutMs: 1234,
      logPath: join(ws, "logs", "plan.log"),
      runner,
      model: "review-model",
      env: { FOO: "bar" },
    });
    expect(res.costUsd).toBe(0.42);
    expect(runner.calls).toHaveLength(1);
    const call = runner.calls[0]!;
    expect(call.cmd).toBe("my-claude");
    expect(call.opts).toMatchObject({ cwd: ws, timeoutMs: 1234, env: { FOO: "bar" } });
    expect(call.args).toEqual(expect.arrayContaining(["--model", "review-model", "--permission-mode", "default"]));
    expect(call.args).not.toContain("default-model");
    expect(call.args.at(-1)).toBe("Read,Glob,Grep,Write");
    expect(existsSync(join(ws, "logs", "plan.log"))).toBe(true);
  });
});

describe("drivers: claude-code errors", () => {
  it("reports the agent's own message when it could not work", async () => {
    const ws = workspace();
    const stdout = JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0, result: "Failed to authenticate: run claude auth login" });
    const res = await new ClaudeCodeDriver().run({ station: "grill", workspace: ws, readOnly: true, timeoutMs: 1000, logPath: join(ws, "l.log"), runner: new FakeRunner(stdout) });
    expect(res.error).toBe("Failed to authenticate: run claude auth login");
    const ok = await new ClaudeCodeDriver().run({ station: "grill", workspace: ws, readOnly: true, timeoutMs: 1000, logPath: join(ws, "l.log"), runner: new FakeRunner("{}") });
    expect(ok.error).toBeUndefined();
  });
});

describe("drivers: usage limit", () => {
  const LIMIT = "You've hit your 5-hour limit · resets 2:10pm (Europe/Warsaw)";
  const at = (iso: string) => new Date(iso);
  const run = async (result: string, now: string) => {
    const ws = workspace();
    const stdout = JSON.stringify({ type: "result", is_error: true, total_cost_usd: 0, result });
    return new ClaudeCodeDriver({ now: () => at(now) }).run({ station: "grill", workspace: ws, readOnly: true, timeoutMs: 1000, logPath: join(ws, "l.log"), runner: new FakeRunner(stdout) });
  };

  it("AC-1 parseUsageLimit reads 2:10pm Europe/Warsaw as 2026-07-01T12:10:00Z at 10:00Z", () => {
    expect(parseUsageLimit(LIMIT, at("2026-07-01T10:00:00Z"))).toEqual({ message: LIMIT, resetAt: "2026-07-01T12:10:00.000Z" });
  });

  it("AC-2 a reset clock time already past moves to the next day (2026-07-02T12:10:00Z)", () => {
    expect(parseUsageLimit(LIMIT, at("2026-07-01T13:00:00Z"))?.resetAt).toBe("2026-07-02T12:10:00.000Z");
  });

  it("AC-3 a usage-limit message with no readable reset time has no resetAt", () => {
    expect(parseUsageLimit("You've hit your 5-hour limit", at("2026-07-01T10:00:00Z"))).toEqual({ message: "You've hit your 5-hour limit" });
    expect(parseUsageLimit("You've hit your limit · resets 2:10pm (Not/AZone)", at("2026-07-01T10:00:00Z"))?.resetAt).toBeUndefined();
  });

  it("AC-4 Invalid API key is not a usage limit", () => {
    expect(parseUsageLimit("Invalid API key · Please run /login", at("2026-07-01T10:00:00Z"))).toBeUndefined();
    expect(parseUsageLimit("Failed to authenticate: run claude auth login", at("2026-07-01T10:00:00Z"))).toBeUndefined();
  });

  it("AC-1 the claude-code driver sets usageLimit with resetAt 2026-07-01T12:10:00Z and the agent message", async () => {
    const res = await run(LIMIT, "2026-07-01T10:00:00Z");
    expect(res.usageLimit).toEqual({ message: LIMIT, resetAt: "2026-07-01T12:10:00.000Z" });
    expect(res.error).toBe(LIMIT);
  });

  it("AC-2 the claude-code driver sets resetAt 2026-07-02T12:10:00Z at 13:00Z", async () => {
    expect((await run(LIMIT, "2026-07-01T13:00:00Z")).usageLimit?.resetAt).toBe("2026-07-02T12:10:00.000Z");
  });

  it("AC-3 the claude-code driver sets usageLimit without resetAt", async () => {
    const res = await run("You've hit your 5-hour limit", "2026-07-01T10:00:00Z");
    expect(res.usageLimit).toEqual({ message: "You've hit your 5-hour limit" });
  });

  it("AC-4 the claude-code driver sets error and no usageLimit for Invalid API key", async () => {
    const res = await run("Invalid API key · Please run /login", "2026-07-01T10:00:00Z");
    expect(res.error).toBe("Invalid API key · Please run /login");
    expect(res.usageLimit).toBeUndefined();
  });
});

describe("drivers: codex", () => {
  const base: AgentRunRequest = { station: "plan", workspace: "/w", readOnly: true, timeoutMs: 1000, logPath: "/l" };
  it("confines read-only stations to writing .codeplant/out", () => {
    const args = codexArgs({ ...base, model: "gpt-x" });
    expect(args.slice(0, 2)).toEqual(["exec", "--json"]);
    expect(args).toEqual(expect.arrayContaining(["--cd", "/w", "--skip-git-repo-check", "--model", "gpt-x"]));
    expect(args).not.toContain("--sandbox");
    expect(args).toContain(`default_permissions="${READ_ONLY_PROFILE}"`);
    expect(args).toContain(`permissions.${READ_ONLY_PROFILE}.filesystem={":root"="read", "/w/.codeplant/out"="write"}`);
    expect(args.at(-2)).toBe("--");
    expect(args.at(-1)).toContain(".codeplant/in/brief.md");
  });
  it("lets implement write the workspace", () => {
    const args = codexArgs({ ...base, station: "implement", readOnly: false }, { model: "m" });
    expect(args).toEqual(expect.arrayContaining(["--sandbox", "workspace-write", "--model", "m"]));
    expect(args.join(" ")).not.toContain("default_permissions");
  });
  it("parses token usage from the JSON event stream and runs via the runner", async () => {
    const stdout = [
      '{"type":"thread.started","thread_id":"t"}',
      '{"type":"turn.completed","usage":{"input_tokens":10,"cached_input_tokens":2,"output_tokens":5}}',
      "not json",
    ].join("\n");
    expect(parseEvents(stdout)).toEqual({ usage: { inputTokens: 10, cachedInputTokens: 2, outputTokens: 5 }, costUsd: undefined });
    const ws = workspace();
    const runner = new FakeRunner(stdout);
    const res = await new CodexDriver().run({ ...base, workspace: ws, logPath: join(ws, "codex.log"), runner });
    expect(res.costUsd).toBeUndefined();
    expect(runner.calls[0]!.cmd).toBe("codex");
    expect(readFileSync(join(ws, "codex.log"), "utf8")).toContain("output 5");
  });
});

describe("drivers: acp", () => {
  const driver = new AcpDriver({ command: process.execPath, args: [FAKE_AGENT] });

  it("runs a session against a fake ACP agent and confines file access", async () => {
    const ws = workspace();
    const logPath = join(ws, "logs", "acp.log");
    const res = await driver.run({ station: "plan", workspace: ws, readOnly: true, timeoutMs: 10_000, logPath });
    expect(res.timedOut).toBe(false);
    expect(res.exitCode).toBe(0);
    expect(readFileSync(join(ws, ".codeplant", "out", "plan.md"), "utf8")).toBe("# Plan\n");
    expect(existsSync(join(ws, "src", "evil.ts"))).toBe(false);

    const seen = JSON.parse(readFileSync(join(ws, ".codeplant", "out", "fake-agent.json"), "utf8"));
    expect(seen.text).toContain(".codeplant/in/brief.md");
    expect(seen.permission.result).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(seen.execPermission.result).toEqual({ outcome: { outcome: "selected", optionId: "no" } });
    expect(seen.brief.result.content).toContain("Do the plan.");
    expect(seen.plan.result).toBeNull();
    expect(seen.forbidden.error.message).toMatch(/outside \.codeplant\/out/);
    expect(seen.escape.error.message).toMatch(/outside the workspace/);
    expect(seen.unknown.error.code).toBe(-32601);

    const log = readFileSync(logPath, "utf8");
    expect(log).toContain('"method":"initialize"');
    expect(log).toContain("some/unknown_notification");
    expect(log).toContain("stopReason: end_turn");
  });

  it("allows execute and writes anywhere in the workspace for implement", async () => {
    const ws = workspace();
    const res = await driver.run({ station: "implement", workspace: ws, readOnly: false, timeoutMs: 10_000, logPath: join(ws, "acp.log") });
    expect(res.exitCode).toBe(0);
    const seen = JSON.parse(readFileSync(join(ws, ".codeplant", "out", "fake-agent.json"), "utf8"));
    expect(seen.execPermission.result).toEqual({ outcome: { outcome: "selected", optionId: "yes" } });
    expect(readFileSync(join(ws, "src", "evil.ts"), "utf8")).toBe("evil");
    expect(seen.escape.error).toBeDefined();
  });

  it("kills the agent on timeout", async () => {
    const ws = workspace();
    const hang = new AcpDriver({ command: process.execPath, args: [FAKE_AGENT, "hang"] });
    const res = await hang.run({ station: "plan", workspace: ws, readOnly: true, timeoutMs: 300, logPath: join(ws, "acp.log") });
    expect(res.timedOut).toBe(true);
    expect(res.durationMs).toBeLessThan(8_000);
    expect(readFileSync(join(ws, "acp.log"), "utf8")).toContain("session/cancel");
  });

  it("refuses docker runners", async () => {
    const docker = { kind: "docker" as const, run: async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 0 }) };
    await expect(
      driver.run({ station: "plan", workspace: tmpdir(), readOnly: true, timeoutMs: 1000, logPath: join(tmpdir(), "x.log"), runner: docker }),
    ).rejects.toThrow(/not supported inside docker/);
  });

  it("reports a missing agent binary clearly", async () => {
    const ws = workspace();
    const missing = new AcpDriver({ command: "/nonexistent/acp-agent", args: [] });
    await expect(
      missing.run({ station: "plan", workspace: ws, readOnly: true, timeoutMs: 1000, logPath: join(ws, "acp.log") }),
    ).rejects.toThrow(/could not start ACP agent/);
  });
});

describe("drivers: registry", () => {
  it("creates each driver", () => {
    expect(createDriver({ driver: "claude-code" }).name).toBe("claude-code");
    expect(createDriver({ driver: "codex", model: "m" }).name).toBe("codex");
    expect(createDriver({ driver: "acp", command: "agent", args: ["--acp"] }).name).toBe("acp");
    expect(() => createDriver({ driver: "acp" })).toThrow(/needs a command/);
  });
});
