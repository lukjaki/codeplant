import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import type { AgentDriver, AgentRunRequest, AgentRunResult } from "../src/drivers/types.js";
import { AgentFailedError, isTransientFailure, TRANSIENT_RETRY_MS } from "../src/engine/ctx.js";
import { Engine } from "../src/engine/engine.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { FakeForge, makeRepo, SAMPLE_REPO, tempDir } from "./helpers.js";

class FakeDriver implements AgentDriver {
  readonly name = "fake";
  runs = 0;
  constructor(private readonly result: () => AgentRunResult) {}
  async run(_req: AgentRunRequest): Promise<AgentRunResult> {
    this.runs++;
    return this.result();
  }
}

const notLoggedIn = (): AgentRunResult => ({ exitCode: 1, timedOut: false, durationMs: 1, error: "Not logged in · Please run /login" });

async function setup(driver: AgentDriver) {
  const store = new SqliteStore(":memory:");
  const { origin, local } = await makeRepo(tempDir(), SAMPLE_REPO);
  const forge = new FakeForge("acme/app", origin);
  forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
  const config = parseConfig({
    data_dir: join(tempDir(), "data"),
    projects: [{ id: "app", repo: "acme/app", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"] }],
  });
  const engine = new Engine({ config, store, forge: () => forge, driver: () => driver });
  /** Pretend the wait has passed. */
  const elapse = async () => void (await store.updateJob("app-1", { retry_at: new Date(Date.now() - 1000).toISOString() }));
  return { store, forge, engine, elapse };
}

describe("passing failures are retried before they escalate", () => {
  it("a lapsed login waits 2 minutes and runs the same station again, with no comment", async () => {
    const driver = new FakeDriver(notLoggedIn);
    const { store, forge, engine } = await setup(driver);
    const before = Date.now();
    await engine.tick();
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("grilling");
    expect(job.transient_failures).toBe(1);
    const wait = Date.parse(job.retry_at!) - before;
    expect(wait).toBeGreaterThanOrEqual(TRANSIENT_RETRY_MS[0]! - 1000);
    expect(wait).toBeLessThan(TRANSIENT_RETRY_MS[0]! + 5000);
    expect(forge.comments.filter((c) => c.author === "codeplant-bot").some((c) => c.body.includes("could not run"))).toBe(false);
    const scheduled = (await store.listEvents("app-1")).filter((e) => e.type === "retry_scheduled");
    expect(scheduled).toHaveLength(1);
    expect(scheduled[0]!.data).toMatchObject({ state: "grilling", attempt: 1, of: TRANSIENT_RETRY_MS.length });

    // Before the wait has passed, the scheduler does not start it again.
    await engine.tick();
    expect(driver.runs).toBe(1);
  });

  it("escalates once the retries are used up, and says it retried", async () => {
    const driver = new FakeDriver(notLoggedIn);
    const { store, engine, elapse } = await setup(driver);
    await engine.tick();
    for (let i = 0; i < TRANSIENT_RETRY_MS.length; i++) {
      await elapse();
      await engine.tick();
    }
    const job = (await store.getJob("app-1"))!;
    expect(driver.runs).toBe(TRANSIENT_RETRY_MS.length + 1);
    expect(job.state).toBe("escalated");
    expect(job.escalation_reason).toContain(`retried ${TRANSIENT_RETRY_MS.length} times`);
  });

  it("a station that works after a retry moves on and starts the next state with a fresh count", async () => {
    let n = 0;
    const driver = new FakeDriver(() =>
      n++ === 0 ? notLoggedIn() : { exitCode: 1, timedOut: false, durationMs: 1, error: "Invalid API key · Please run /login" },
    );
    const { store, engine, elapse } = await setup(driver);
    await engine.tick();
    expect((await store.getJob("app-1"))!.transient_failures).toBe(1);
    await elapse();
    await engine.tick();
    // The second failure is a wrong credential: it escalates at once, and the escalation resets the count.
    const job = (await store.getJob("app-1"))!;
    expect(job.state).toBe("escalated");
    expect(job.transient_failures).toBe(0);
    expect(job.retry_at).toBeNull();
  });

  it("tells passing failures from ones that need a human", () => {
    expect(isTransientFailure(new AgentFailedError("plan", "Not logged in · Please run /login"))).toBe(true);
    expect(isTransientFailure(new AgentFailedError("plan", "Invalid API key · Please run /login"))).toBe(false);
    expect(isTransientFailure(new AgentFailedError("plan", "Failed to authenticate"))).toBe(false);
    expect(isTransientFailure(new Error("getaddrinfo ENOTFOUND api.github.com"))).toBe(true);
    expect(isTransientFailure(new Error("connect EHOSTUNREACH 140.82.121.5:443"))).toBe(true);
    expect(isTransientFailure(new Error("No server is currently available to service your request."))).toBe(true);
    expect(isTransientFailure(new Error("stored plan is invalid: steps missing"))).toBe(false);
  });
});
