import { chmodSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { ClaudeCodeDriver } from "../src/drivers/claude-code.js";
import type { AgentDriver, AgentRunRequest, AgentRunResult } from "../src/drivers/types.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { newJob } from "../src/store/types.js";
import { FakeForge, makeRepo, SAMPLE_REPO, tempDir } from "./helpers.js";

const LIMIT = "You've hit your 5-hour limit · resets 2:10pm (Europe/Warsaw)";
const HOUR = 60 * 60_000;

/** A driver that returns a fixed result and counts its runs. */
class FakeDriver implements AgentDriver {
  readonly stations: string[] = [];
  constructor(
    readonly name: string,
    private readonly result: () => AgentRunResult,
  ) {}
  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    this.stations.push(req.station);
    return this.result();
  }
}

const limited = (resetAt?: string) => (): AgentRunResult => ({
  exitCode: 1,
  timedOut: false,
  durationMs: 1,
  error: LIMIT,
  usageLimit: resetAt ? { message: LIMIT, resetAt } : { message: LIMIT },
});
const failing = (): AgentRunResult => ({ exitCode: 1, timedOut: false, durationMs: 1, error: "boom" });

/** One project per id, each with its own repository, forge and ticket #1 triggered by alice. */
async function setup(ids: string[]) {
  const store = new SqliteStore(":memory:");
  const forges: Record<string, FakeForge> = {};
  const projects = [];
  for (const id of ids) {
    const { origin, local } = await makeRepo(tempDir(), SAMPLE_REPO);
    forges[id] = new FakeForge(`acme/${id}`, origin);
    forges[id].addTicket(1, "Add multiply", "We need multiply.", "alice");
    projects.push({ id, repo: `acme/${id}`, local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"] });
  }
  const config = parseConfig({ data_dir: join(tempDir(), "data"), projects });
  const engine = (driver: (projectId: string) => AgentDriver) => new Engine({ config, store, forge: (p) => forges[p.id]!, driver: (p) => driver(p.id) });
  return { store, forges, engine };
}

const codeplantComments = (forge: FakeForge) => forge.comments.filter((c) => c.author === "codeplant-bot");

describe("usage-limit holds", () => {
  it("AC-5 newJob() sets usage_limit_until to null and usage_limit_held_ms to 0", () => {
    const job = newJob("app", 1, new Date().toISOString());
    expect(job.usage_limit_until).toBeNull();
    expect(job.usage_limit_held_ms).toBe(0);
  });

  it("AC-4 a job whose agent reports Invalid API key escalates with \"The grill agent could not run, so nothing was attempted. Fix the agent's setup, then comment /retry.\"", async () => {
    const { store, forges, engine } = await setup(["app"]);
    const claude = join(tempDir(), "claude");
    writeFileSync(claude, `#!/bin/sh\necho '{"is_error":true,"total_cost_usd":0,"result":"Invalid API key · Please run /login"}'\n`);
    chmodSync(claude, 0o755);
    await engine(() => new ClaudeCodeDriver({ command: claude })).tick();
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("escalated");
    expect(job.usage_limit_until).toBeNull();
    expect(job.escalation_reason).toBe("The grill agent could not run, so nothing was attempted. Fix the agent's setup, then comment /retry.");
    expect(codeplantComments(forges.app!).at(-1)?.body).toContain("Invalid API key · Please run /login");
  });

  it("AC-5 a usage limit with a reset time holds the job until the reset time plus 2 minutes", async () => {
    const { store, engine } = await setup(["app"]);
    const reset = new Date(Date.now() + HOUR).toISOString();
    await engine(() => new FakeDriver("claude-code", limited(reset))).tick();
    const job = (await store.getJob("app-1"))!;
    expect(job.usage_limit_until).toBe(new Date(Date.parse(reset) + 2 * 60_000).toISOString());
    const held = (await store.listEvents("app-1")).filter((e) => e.type === "held");
    expect(held).toHaveLength(1);
    expect(held[0]!.data).toEqual({ reason: "usage limit", driver: "claude-code", resumes_at: job.usage_limit_until, message: LIMIT });
  });

  it("AC-5 the held job is not escalated and its station_attempt does not change", async () => {
    const { store, engine } = await setup(["app"]);
    await engine(() => new FakeDriver("claude-code", limited(new Date(Date.now() + HOUR).toISOString()))).tick();
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("grilling");
    expect(job.station_attempt).toBe(0);
    expect(job.escalation_reason).toBeNull();
    expect((await store.listEvents("app-1")).some((e) => e.type === "escalated")).toBe(false);
  });

  it("AC-6 a usage limit without a reset time holds the job for 15 minutes", async () => {
    const { store, engine } = await setup(["app"]);
    const before = Date.now();
    await engine(() => new FakeDriver("claude-code", limited())).tick();
    const after = Date.now();
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("grilling");
    const until = Date.parse(job.usage_limit_until!);
    expect(until).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(until).toBeLessThanOrEqual(after + 15 * 60_000);
  });

  it("AC-12 a usage-limit hold posts no comment on the ticket or the change request", async () => {
    const { store, forges, engine } = await setup(["app"]);
    await engine(() => new FakeDriver("claude-code", limited(new Date(Date.now() + HOUR).toISOString()))).tick();
    expect((await store.getJob("app-1"))!.usage_limit_until).not.toBeNull();
    expect(codeplantComments(forges.app!)).toEqual([]);
    expect(forges.app!.crComments).toEqual([]);
  });

  it("AC-7 the scheduler starts no run before the hold end time and runs the same station at or after it", async () => {
    const { store, engine } = await setup(["app"]);
    const driver = new FakeDriver("claude-code", limited(new Date(Date.now() + HOUR).toISOString()));
    const e = engine(() => driver);
    await e.tick();
    expect(driver.stations).toEqual(["grill"]);
    await e.tick();
    expect(driver.stations).toEqual(["grill"]);
    // The hold ends: move the stored end time into the past.
    await store.updateJob("app-1", { usage_limit_until: new Date(Date.now() - 1000).toISOString() });
    await e.tick();
    expect(driver.stations).toEqual(["grill", "grill"]);
  });

  it("AC-8 an active hold on claude-code skips a claude-code job in another project and runs a job with a different driver", async () => {
    const { store, engine } = await setup(["app", "web", "ops"]);
    await store.createJob("app", 1, { usage_limit_until: new Date(Date.now() + HOUR).toISOString() });
    const claude = new FakeDriver("claude-code", failing);
    const codex = new FakeDriver("codex", failing);
    await engine((id) => (id === "ops" ? codex : claude)).tick();
    expect(claude.stations).toEqual([]);
    expect(codex.stations).toEqual(["grill"]);
    expect((await store.getJob("web-1"))!.state).toBe("grilling");
  });

  it("AC-9 the held job and another job for the same driver have the note \"held: usage limit, resumes at 14:10\" and queued_reason usage_limit", async () => {
    setFlag("factory_activity", true);
    const { store, engine } = await setup(["app", "web"]);
    const until = new Date();
    until.setDate(until.getDate() + 1);
    until.setHours(14, 10, 0, 0);
    await store.createJob("app", 1, { usage_limit_until: until.toISOString() });
    const claude = new FakeDriver("claude-code", failing);
    await engine(() => claude).tick();
    expect(claude.stations).toEqual([]);
    for (const id of ["app-1", "web-1"]) {
      const job = (await store.getJob(id))!;
      expect(job.note).toBe("held: usage limit, resumes at 14:10");
      expect(job.queued_reason).toBe("usage_limit");
    }
  });

  it("AC-10 a new Engine on the same store starts no run for the held driver until the hold end time", async () => {
    const { store, engine } = await setup(["app"]);
    await engine(() => new FakeDriver("claude-code", limited(new Date(Date.now() + HOUR).toISOString()))).tick();
    expect((await store.getJob("app-1"))!.usage_limit_until).not.toBeNull();

    const restarted = new FakeDriver("claude-code", failing);
    const e = engine(() => restarted);
    await e.tick();
    expect(restarted.stations).toEqual([]);
    await store.updateJob("app-1", { usage_limit_until: new Date(Date.now() - 1000).toISOString() });
    await e.tick();
    expect(restarted.stations).toEqual(["grill"]);
  });

  it("AC-11 a job held for more than 24 hours in total escalates with the agent's last message", async () => {
    const { store, forges, engine } = await setup(["app"]);
    await store.createJob("app", 1, { usage_limit_held_ms: 25 * HOUR });
    await engine(() => new FakeDriver("claude-code", limited(new Date(Date.now() + HOUR).toISOString()))).tick();
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("escalated");
    expect(job.resume_state).toBe("grilling");
    expect(job.escalation_reason).toContain("usage limit");
    expect(codeplantComments(forges.app!).at(-1)?.body).toContain(LIMIT);
  });

  it("AC-11 a far-future epoch reset time holds the job for 15 minutes only", async () => {
    const { store, engine } = await setup(["app"]);
    const claude = join(tempDir(), "claude");
    writeFileSync(claude, `#!/bin/sh\necho '{"is_error":true,"total_cost_usd":0,"result":"Claude AI usage limit reached|9999999999"}'\n`);
    chmodSync(claude, 0o755);
    const before = Date.now();
    await engine(() => new ClaudeCodeDriver({ command: claude })).tick();
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("grilling");
    const until = Date.parse(job.usage_limit_until!);
    expect(until).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
    expect(job.usage_limit_held_ms).toBeLessThanOrEqual(15 * 60_000);
  });

  it("AC-11 an invalid reset time holds the job for 15 minutes", async () => {
    const { store, engine } = await setup(["app"]);
    const before = Date.now();
    await engine(() => new FakeDriver("claude-code", limited("not a date"))).tick();
    const until = Date.parse((await store.getJob("app-1"))!.usage_limit_until!);
    expect(until).toBeGreaterThanOrEqual(before + 15 * 60_000);
    expect(until).toBeLessThanOrEqual(Date.now() + 15 * 60_000);
  });

  it("AC-11 a new hold that takes the total past 24 hours escalates at once", async () => {
    const { store, engine } = await setup(["app"]);
    await store.createJob("app", 1, { usage_limit_held_ms: 23 * HOUR });
    await engine(() => new FakeDriver("claude-code", limited(new Date(Date.now() + 2 * HOUR).toISOString()))).tick();
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("escalated");
    expect(job.usage_limit_until).toBeNull();
  });
});
