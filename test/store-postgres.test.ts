import pg from "pg";
import { afterAll, describe, expect, it } from "vitest";
import { PostgresStore } from "../src/store/postgres.js";
import { exec } from "../src/util/exec.js";
import { storeConformance } from "./store-conformance.js";

/**
 * Runs against CODEPLANT_TEST_PG_URL when set. Otherwise, if Docker is available, starts a
 * throwaway postgres:17-alpine on a random local port for the duration of this file.
 */
async function startPostgres(): Promise<{ url: string; stop: () => Promise<void> } | undefined> {
  const cwd = process.cwd();
  const probe = await exec("docker", ["info", "--format", "{{.ServerVersion}}"], { cwd, timeoutMs: 10_000 }).catch(() => undefined);
  if (!probe || probe.code !== 0) return undefined;
  const run = await exec(
    "docker",
    ["run", "-d", "--rm", "--label", "codeplant.test=postgres", "-e", "POSTGRES_PASSWORD=pw", "-p", "127.0.0.1::5432", "postgres:17-alpine"],
    { cwd, timeoutMs: 300_000 },
  );
  if (run.code !== 0) return undefined;
  const id = run.stdout.trim();
  const stop = async () => {
    await exec("docker", ["rm", "-f", id], { cwd, timeoutMs: 30_000 });
  };
  try {
    const port = await exec("docker", ["port", id, "5432/tcp"], { cwd });
    const hostPort = port.stdout.trim().split("\n")[0]?.split(":").pop();
    if (port.code !== 0 || !hostPort) throw new Error(`docker port failed: ${port.stderr}`);
    const url = `postgres://postgres:pw@127.0.0.1:${hostPort}/postgres`;
    const deadline = Date.now() + 60_000;
    for (;;) {
      const client = new pg.Client({ connectionString: url });
      client.on("error", () => {});
      try {
        await client.connect();
        await client.query("SELECT 1");
        await client.end();
        break;
      } catch (err) {
        await client.end().catch(() => {});
        if (Date.now() > deadline) throw err;
        await new Promise((r) => setTimeout(r, 300));
      }
    }
    return { url, stop };
  } catch (err) {
    await stop();
    throw err;
  }
}

const envUrl = process.env.CODEPLANT_TEST_PG_URL;
const started = envUrl ? undefined : await startPostgres();
const url = envUrl ?? started?.url;

afterAll(async () => {
  await started?.stop();
});

async function freshStore(): Promise<PostgresStore> {
  const store = await PostgresStore.connect(url!);
  const admin = new pg.Client({ connectionString: url! });
  await admin.connect();
  await admin.query("TRUNCATE jobs, events, baseline_change_requests, attributions RESTART IDENTITY");
  await admin.end();
  return store;
}

describe.skipIf(!url)("PostgresStore", () => {
  storeConformance("postgres", freshStore);

  it("connect is idempotent (schema already exists)", async () => {
    const a = await freshStore();
    const b = await PostgresStore.connect(url!);
    await a.createJob("p", 1);
    expect((await b.getJob("p-1"))?.id).toBe("p-1");
    await a.close();
    await b.close();
  });

  it("concurrent updates to different fields both survive", async () => {
    const store = await freshStore();
    await store.createJob("p", 1);
    await Promise.all([
      store.updateJob("p-1", { round: 2 }),
      store.updateJob("p-1", { branch: "b" }),
      store.updateJob("p-1", { state: "planning" }),
    ]);
    expect(await store.getJob("p-1")).toMatchObject({ round: 2, branch: "b", state: "planning" });
    expect((await store.listJobs({ states: ["planning"] })).map((j) => j.id)).toEqual(["p-1"]);
    await store.close();
  });

  it("clamps listAllEvents limit to 5000", async () => {
    const store = await freshStore();
    await store.createJob("p", 1);
    const admin = new pg.Client({ connectionString: url! });
    await admin.connect();
    await admin.query(
      `INSERT INTO events (job_id, project_id, ts, type, data) SELECT 'p-1', 'p', now(), 't', '{}'::jsonb FROM generate_series(1, 5010)`,
    );
    await admin.end();
    expect(await store.listAllEvents()).toHaveLength(500);
    expect(await store.listAllEvents({ limit: 100_000 })).toHaveLength(5000);
    await store.close();
  });

  it("notifies listeners of appended events", async () => {
    const store = await freshStore();
    await store.createJob("p", 1);
    const seen: number[] = [];
    const stop = await store.listen((seq) => seen.push(seq));
    const e1 = await store.appendEvent("p-1", "a");
    const e2 = await store.appendEvent("p-1", "b");
    const deadline = Date.now() + 5_000;
    while (seen.length < 2 && Date.now() < deadline) await new Promise((r) => setTimeout(r, 10));
    expect(seen).toEqual([e1.seq, e2.seq]);
    await stop();
    await store.close();
  });
});
