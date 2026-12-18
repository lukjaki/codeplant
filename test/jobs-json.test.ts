import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { EXAMPLE_CONFIG } from "../src/config.js";
import { formatJobsJson, selectJobs, summary } from "../src/jobs.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { newJob } from "../src/store/types.js";

const NOW = "2026-01-01T00:00:00.000Z";
const KEYS = [
  "id",
  "project_id",
  "ticket_number",
  "state",
  "work_type",
  "parent_job_id",
  "repair_attempts",
  "cost_usd",
  "cr_url",
  "escalation_reason",
  "created_at",
  "updated_at",
  "queued_reason",
  "reason",
  "priority",
  "effective_priority",
];

describe("codeplant jobs --json", () => {
  it("AC-1 each JSON job deep-equals summary(job) with exactly the 16 keys and cost_usd as number 1.5", () => {
    const job = newJob("p1", 3, NOW, {
      state: "implementing",
      work_type: "feature",
      parent_job_id: "p1-2",
      repair_attempts: 2,
      cost_usd: 1.5,
      cr_url: "https://example.com/cr/3",
      escalation_reason: "needs a human",
    });
    const parsed: unknown = JSON.parse(formatJobsJson([job]));
    expect(Array.isArray(parsed)).toBe(true);
    const list = parsed as Record<string, unknown>[];
    expect(list).toHaveLength(1);
    expect(list[0]).toEqual(summary(job));
    expect(Object.keys(list[0] ?? {}).sort()).toEqual([...KEYS].sort());
    expect(list[0]?.cost_usd).toBe(1.5);
    expect(typeof list[0]?.cost_usd).toBe("number");
  });

  it("AC-2 null work_type, parent_job_id, cr_url, escalation_reason are present as null", () => {
    const job = newJob("p1", 4, NOW);
    const [item] = JSON.parse(formatJobsJson([job])) as Record<string, unknown>[];
    for (const key of ["work_type", "parent_job_id", "cr_url", "escalation_reason"]) {
      expect(item).toHaveProperty(key);
      expect(item?.[key]).toBeNull();
    }
  });

  it("AC-3 empty list formats as exactly \"[]\\n\" without 'no jobs'", () => {
    const out = formatJobsJson([]);
    expect(out).toBe("[]\n");
    expect(out).not.toContain("no jobs");
  });

  it("AC-4 two jobs format as JSON.stringify(jobs.map(summary), null, 2) + \"\\n\"", () => {
    const jobs = [newJob("p1", 1, NOW, { cost_usd: 0.25 }), newJob("p2", 2, NOW, { state: "done" })];
    expect(formatJobsJson(jobs)).toBe(`${JSON.stringify(jobs.map(summary), null, 2)}\n`);
  });

  it("AC-5 selectJobs returns only active jobs without --all and both with --all", async () => {
    const store = new SqliteStore(":memory:");
    try {
      const active = await store.createJob("p1", 1, { state: "implementing" });
      const done = await store.createJob("p1", 2, { state: "done" });

      const activeOnly = await selectJobs(store, {});
      expect(activeOnly.map((j) => j.id)).toEqual([active.id]);
      const activeJson = JSON.parse(formatJobsJson(activeOnly)) as { id: string }[];
      expect(activeJson.map((j) => j.id)).toEqual([active.id]);

      const all = await selectJobs(store, { all: true });
      expect(all.map((j) => j.id).sort()).toEqual([active.id, done.id].sort());
      const allJson = JSON.parse(formatJobsJson(all)) as { id: string }[];
      expect(allJson.map((j) => j.id).sort()).toEqual([active.id, done.id].sort());
    } finally {
      await store.close();
    }
  });

  it("AC-5 the jobs command with --json prints the active jobs from the configured store", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplant-jobs-json-"));
    const argv = process.argv;
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    try {
      const configPath = join(dir, "config.yml");
      writeFileSync(configPath, EXAMPLE_CONFIG.replace("data_dir: ~/.codeplant/data", `data_dir: ${dir}`));
      const seed = new SqliteStore(join(dir, "codeplant.db"));
      const active = await seed.createJob("my-app", 1, { state: "implementing" });
      await seed.createJob("my-app", 2, { state: "done" });
      const expected = formatJobsJson(await selectJobs(seed, {}));
      await seed.close();

      process.argv = [argv[0] ?? "node", "codeplant", "-c", configPath, "jobs", "--json"];
      vi.resetModules();
      await import("../src/cli.js");
      await vi.waitFor(() => expect(write).toHaveBeenCalled());

      expect(write).toHaveBeenCalledTimes(1);
      const out = String(write.mock.calls[0]?.[0]);
      expect(out).toBe(expected);
      expect((JSON.parse(out) as { id: string }[]).map((j) => j.id)).toEqual([active.id]);
    } finally {
      write.mockRestore();
      process.argv = argv;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
