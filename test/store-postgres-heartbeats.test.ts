import { beforeEach, describe, expect, it, vi } from "vitest";
import { setFlag } from "../src/flags.js";
import type { Heartbeat } from "../src/store/types.js";

/**
 * Unit tests for the PostgresStore heartbeat code with a fake `pg` pool. They run without
 * Docker, so Verify covers the Postgres code. test/store-postgres.test.ts runs the same
 * behaviour against a real server through the conformance suite.
 */
const fake = vi.hoisted(() => {
  const state = {
    log: [] as string[],
    rows: new Map<string, { host: string; pid: number; doc: unknown }>(),
    failCreate: 0,
    reset() {
      state.log = [];
      state.rows.clear();
      state.failCreate = 0;
    },
  };
  async function query(sql: string, params: unknown[] = []): Promise<{ rows: unknown[] }> {
    const text = sql.trim();
    state.log.push(text.split(/\s+/).slice(0, 6).join(" "));
    if (text.includes("CREATE TABLE IF NOT EXISTS heartbeats") && state.failCreate > 0) {
      state.failCreate -= 1;
      throw new Error("create failed");
    }
    if (text.startsWith("INSERT INTO heartbeats")) {
      const [host, pid, doc] = params as [string, number, string];
      state.rows.set(`${host}\u0000${pid}`, { host, pid, doc: JSON.parse(doc) });
    }
    if (text.startsWith("SELECT doc FROM heartbeats")) {
      const rows = [...state.rows.values()].sort((a, b) => (a.host === b.host ? a.pid - b.pid : a.host < b.host ? -1 : 1));
      return { rows: rows.map((r) => ({ doc: r.doc })) };
    }
    return { rows: [] };
  }
  class Pool {
    on(): void {}
    async connect() {
      return { query, release() {} };
    }
    query = query;
    async end(): Promise<void> {}
  }
  return { state, Pool };
});

vi.mock("pg", () => ({ default: { Pool: fake.Pool } }));

const { PostgresStore } = await import("../src/store/postgres.js");

function hb(host: string, pid: number, writtenAt: string, jobs: Heartbeat["jobs"] = []): Heartbeat {
  return { host, pid, written_at: writtenAt, last_tick_at: null, poll_interval_seconds: 5, jobs };
}

const createCount = () => fake.state.log.filter((l) => l.includes("CREATE TABLE IF NOT EXISTS heartbeats")).length;

describe("PostgresStore heartbeats (fake pool)", () => {
  beforeEach(() => fake.state.reset());

  it("AC-1 PostgresStore keys heartbeats by host and pid, and a rewrite replaces only its own record", async () => {
    setFlag("factory_activity", true);
    const store = await PostgresStore.connect("postgres://fake");
    await store.writeHeartbeat(hb("b", 2, "2026-03-01T10:00:00.000Z"));
    await store.writeHeartbeat(hb("a", 1, "2026-03-01T10:00:00.000Z"));
    const job = { job_id: "p-1", station: "implement", started_at: "2026-03-01T10:00:30.000Z" };
    await store.writeHeartbeat(hb("a", 1, "2026-03-01T10:01:00.000Z", [job]));
    expect(await store.listHeartbeats()).toEqual([
      hb("a", 1, "2026-03-01T10:01:00.000Z", [job]),
      hb("b", 2, "2026-03-01T10:00:00.000Z"),
    ]);
    // The table is created once per store, under the schema advisory lock.
    expect(createCount()).toBe(1);
    expect(fake.state.log).toContain("SELECT pg_advisory_xact_lock($1)");
    await store.close();
  });

  it("retries table creation after a failure", async () => {
    setFlag("factory_activity", true);
    const store = await PostgresStore.connect("postgres://fake");
    fake.state.failCreate = 1;
    await expect(store.listHeartbeats()).rejects.toThrow("create failed");
    expect(fake.state.log).toContain("ROLLBACK");
    expect(await store.listHeartbeats()).toEqual([]);
    expect(createCount()).toBe(2);
  });

  it("does nothing while factory_activity is off", async () => {
    const store = await PostgresStore.connect("postgres://fake");
    await store.writeHeartbeat(hb("a", 1, "2026-03-01T10:00:00.000Z"));
    expect(await store.listHeartbeats()).toEqual([]);
    expect(createCount()).toBe(0);
    expect(fake.state.rows.size).toBe(0);
  });
});
