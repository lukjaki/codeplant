import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_CONFIG, type Project, ProjectSchema } from "../src/config.js";
import { formatJobsJson, selectJobs, summary } from "../src/jobs.js";
import { buildStatus, formatStatusJson, formatStatusText, type ProjectStatus } from "../src/status.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { type JobPatch, newJob } from "../src/store/types.js";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const ago = (seconds: number) => new Date(NOW.getTime() - seconds * 1000).toISOString();
const CREATED = ago(7 * 24 * 3600);

function project(id: string, extra: Record<string, unknown> = {}): Project {
  return ProjectSchema.parse({ id, repo: "owner/repo", local_path: "/tmp/x", trigger_allowlist: ["a"], approvers: ["a"], ...extra });
}
const GH = project("p1");
const job = (n: number, init: JobPatch) => newJob("p1", n, CREATED, init);
const only = (s: ProjectStatus[]) => {
  expect(s).toHaveLength(1);
  return s[0]!;
};

describe("buildStatus", () => {
  it("AC-2 jobs in all six waiting states are in the waiting group with their D7 commands", () => {
    const jobs = [
      job(1, { state: "awaiting_reply" }),
      job(2, { state: "awaiting_approval" }),
      job(3, { state: "awaiting_repro_confirmation" }),
      job(4, { state: "awaiting_plan_approval" }),
      job(5, { state: "escalated", spec_hash: "h", approved_spec_hash: "h" }),
      job(6, { state: "in_review", cr_url: "https://github.com/owner/repo/pull/9" }),
    ];
    const s = only(buildStatus([GH], jobs, new Map(), NOW));
    expect(s.in_progress).toEqual([]);
    expect(s.recently_finished).toEqual([]);
    expect(Object.fromEntries(s.waiting.map((w) => [w.state, w.commands]))).toEqual({
      awaiting_reply: ["reply", "/abandon"],
      awaiting_approval: ["/approve-spec", "/revise", "/abandon"],
      awaiting_repro_confirmation: ["/confirm-repro", "/revise", "/abandon"],
      awaiting_plan_approval: ["/approve-plan", "/replan", "/abandon"],
      escalated: ["/retry", "/replan", "/revise", "/abandon"],
      in_review: ["/fix", "/merge", "/abandon"],
    });
  });

  it("AC-3 escalated job commands depend on the approved spec and the split parent", () => {
    const withSpec = job(1, { state: "escalated", spec_hash: "h", approved_spec_hash: "h" });
    const noSpec = job(2, { state: "escalated" });
    const child = job(3, { state: "escalated", spec_hash: "h", approved_spec_hash: "h", parent_job_id: "p1-1" });
    const s = only(buildStatus([GH], [withSpec, noSpec, child], new Map(), NOW));
    const cmds = (id: string) => s.waiting.find((w) => w.id === id)?.commands;
    expect(cmds(withSpec.id)).toEqual(["/retry", "/replan", "/revise", "/abandon"]);
    expect(cmds(noSpec.id)).toEqual(["/retry", "/abandon"]);
    expect(cmds(child.id)).toEqual(["/retry", "/replan", "/abandon"]);
  });

  it("AC-4 in_review uses cr_url as link and awaiting_approval uses the ticket URL", () => {
    const review = job(1, { state: "in_review", cr_url: "https://github.com/owner/repo/pull/9" });
    const approval = job(2, { state: "awaiting_approval" });
    const s = only(buildStatus([GH], [review, approval], new Map(), NOW));
    expect(s.waiting.find((w) => w.id === review.id)?.link).toBe("https://github.com/owner/repo/pull/9");
    expect(s.waiting.find((w) => w.id === approval.id)?.link).toBe("https://github.com/owner/repo/issues/2");

    const gl = project("p1", { forge: "gitlab", repo: "group/name", gitlab_base_url: "https://gitlab.example.com" });
    expect(only(buildStatus([gl], [approval], new Map(), NOW)).waiting[0]?.link).toBe("https://gitlab.example.com/group/name/-/issues/2");
  });

  it("AC-5 active and queued_for_merge jobs are in progress with station, since and running_seconds", () => {
    const active = job(1, { state: "implementing" });
    const queued = job(2, { state: "queued_for_merge" });
    const ts = new Map([
      [active.id, ago(90)],
      [queued.id, ago(600)],
    ]);
    const s = only(buildStatus([GH], [active, queued], ts, NOW));
    expect(s.waiting).toEqual([]);
    const a = s.in_progress.find((j) => j.id === active.id);
    expect(a?.station).toBe("implementing");
    expect(a?.since).toBe(ago(90));
    expect(a?.running_seconds).toBeCloseTo(90, 0);
    const q = s.in_progress.find((j) => j.id === queued.id);
    expect(q?.station).toBe("merge queue");
    expect(q?.since).toBe(ago(600));
    expect(q?.running_seconds).toBe(600);
  });

  it("AC-6 since equals created_at when the job has no state event", () => {
    const j = job(1, { state: "planning" });
    const s = only(buildStatus([GH], [j], new Map(), NOW));
    expect(s.in_progress[0]?.since).toBe(j.created_at);
    expect(s.in_progress[0]?.running_seconds).toBe(7 * 24 * 3600);
  });

  it("AC-7 only merged, abandoned and declined jobs from the last 24 hours are recently finished", () => {
    const merged = job(1, { state: "merged" });
    const abandoned = job(2, { state: "abandoned" });
    const declined = job(3, { state: "declined" });
    const oldMerged = job(4, { state: "merged" });
    const done = newJob("p1", 5, ago(3600), { state: "done" });
    const ts = new Map([
      [merged.id, ago(3600)],
      [abandoned.id, ago(3600)],
      [declined.id, ago(3600)],
      [oldMerged.id, ago(25 * 3600)],
      [done.id, ago(3600)],
    ]);
    const s = only(buildStatus([GH], [merged, abandoned, declined, oldMerged, done], ts, NOW));
    expect(s.recently_finished.map((f) => f.id).sort()).toEqual([merged.id, abandoned.id, declined.id].sort());
    for (const f of s.recently_finished) expect(f.finished_at).toBe(ago(3600));
    expect(s.waiting).toEqual([]);
    expect(s.in_progress).toEqual([]);
  });
});

describe("status formatting", () => {
  it("AC-8 text output has a section per project and explicit empty lines for empty groups", () => {
    const jobs = [job(1, { state: "awaiting_approval" }), job(2, { state: "implementing" }), job(3, { state: "merged" })];
    const ts = new Map([[jobs[2]!.id, ago(60)]]);
    const out = formatStatusText(buildStatus([GH, project("empty")], jobs, ts, NOW));
    const [first, second] = out.split("\nempty\n");
    expect(first).toContain("p1");
    expect(first).toContain("p1-1");
    expect(first).toContain("/approve-spec");
    expect(first).not.toContain("nothing");
    expect(second).toBeDefined();
    expect(second).toContain("nothing waiting");
    expect(second).toContain("nothing in progress");
    expect(second).toContain("nothing finished");
  });

  it("AC-9 JSON output is an indented array per project with summary fields and D5 extra fields", () => {
    const w = job(1, { state: "awaiting_approval", cost_usd: 1.5 });
    const p = job(2, { state: "verifying" });
    const f = job(3, { state: "merged" });
    const ts = new Map([
      [p.id, ago(30)],
      [f.id, ago(60)],
    ]);
    const status = buildStatus([GH, project("empty")], [w, p, f], ts, NOW);
    const out = formatStatusJson(status);
    expect(out).toBe(`${JSON.stringify(status, null, 2)}\n`);
    expect(out.endsWith("]\n")).toBe(true);
    const parsed = JSON.parse(out) as Record<string, unknown>[];
    expect(parsed.map((x) => Object.keys(x).sort())).toEqual([
      ["in_progress", "project_id", "recently_finished", "waiting"],
      ["in_progress", "project_id", "recently_finished", "waiting"],
    ]);
    expect(parsed.map((x) => x.project_id)).toEqual(["p1", "empty"]);
    const [proj] = parsed as unknown as ProjectStatus[];
    expect(proj?.waiting).toEqual([{ ...summary(w), link: "https://github.com/owner/repo/issues/1", commands: ["/approve-spec", "/revise", "/abandon"] }]);
    expect(proj?.in_progress).toEqual([{ ...summary(p), station: "verifying", since: ago(30), running_seconds: 30 }]);
    expect(proj?.recently_finished).toEqual([{ ...summary(f), finished_at: ago(60) }]);
  });
});

describe("codeplant status CLI", () => {
  afterEach(() => {
    vi.doUnmock("../src/runtime.js");
    vi.restoreAllMocks();
  });

  async function runCli(dir: string, args: string[]): Promise<{ out: string; forge: ReturnType<typeof vi.fn>; secrets: ReturnType<typeof vi.fn> }> {
    const argv = process.argv;
    const forge = vi.fn(() => {
      throw new Error("forgeFactory must not be called");
    });
    const secrets = vi.fn(() => {
      throw new Error("secretProvider must not be called");
    });
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const write = vi.spyOn(process.stdout, "write").mockImplementation(() => true);
    const exitCode = process.exitCode;
    try {
      process.argv = [argv[0] ?? "node", "codeplant", "-c", join(dir, "config.yml"), ...args];
      vi.resetModules();
      vi.doMock("../src/runtime.js", async (orig) => ({ ...(await orig<typeof import("../src/runtime.js")>()), forgeFactory: forge, secretProvider: secrets }));
      await import("../src/cli.js");
      await vi.waitFor(() => expect(write).toHaveBeenCalled());
      expect(process.exitCode ?? 0).toBe(0);
      expect(fetchSpy).not.toHaveBeenCalled();
      return { out: write.mock.calls.map((c) => String(c[0])).join(""), forge, secrets };
    } finally {
      write.mockRestore();
      process.argv = argv;
      process.exitCode = exitCode;
    }
  }

  it("AC-10 codeplant status and codeplant status --json print the store's jobs without a forge or secrets", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-"));
    try {
      writeFileSync(join(dir, "config.yml"), EXAMPLE_CONFIG.replace("data_dir: ~/.codeplant/data", `data_dir: ${dir}`));
      const seed = new SqliteStore(join(dir, "codeplant.db"));
      const waiting = await seed.createJob("my-app", 1, { state: "awaiting_approval" });
      const running = await seed.createJob("my-app", 2, { state: "planning" });
      await seed.appendEvent(running.id, "state", { from: "grilling", to: "planning" });
      const merged = await seed.createJob("my-app", 3, { state: "merged" });
      await seed.appendEvent(merged.id, "state", { from: "queued_for_merge", to: "merged" });
      await seed.close();

      const text = await runCli(dir, ["status"]);
      expect(text.out).toContain("my-app");
      expect(text.out).toContain(waiting.id);
      expect(text.out).toContain("https://github.com/owner/my-app/issues/1");
      expect(text.out).toContain(running.id);
      expect(text.out).toContain(merged.id);
      expect(text.forge).not.toHaveBeenCalled();
      expect(text.secrets).not.toHaveBeenCalled();

      const json = await runCli(dir, ["status", "--json"]);
      const [p] = JSON.parse(json.out) as ProjectStatus[];
      expect(p?.project_id).toBe("my-app");
      expect(p?.waiting.map((j) => j.id)).toEqual([waiting.id]);
      expect(p?.in_progress.map((j) => j.id)).toEqual([running.id]);
      expect(p?.recently_finished.map((j) => j.id)).toEqual([merged.id]);
      expect(json.forge).not.toHaveBeenCalled();
      expect(json.secrets).not.toHaveBeenCalled();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC-11 codeplant jobs --json still prints the same array of summary(job) objects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-jobs-"));
    try {
      writeFileSync(join(dir, "config.yml"), EXAMPLE_CONFIG.replace("data_dir: ~/.codeplant/data", `data_dir: ${dir}`));
      const seed = new SqliteStore(join(dir, "codeplant.db"));
      await seed.createJob("my-app", 1, { state: "implementing", cost_usd: 0.5 });
      await seed.createJob("my-app", 2, { state: "awaiting_approval" });
      await seed.createJob("my-app", 3, { state: "merged" });
      const active = await selectJobs(seed, {});
      await seed.close();

      const { out } = await runCli(dir, ["jobs", "--json"]);
      expect(out).toBe(formatJobsJson(active));
      expect(out).toBe(`${JSON.stringify(active.map(summary), null, 2)}\n`);
      const parsed = JSON.parse(out) as Record<string, unknown>[];
      for (const item of parsed) {
        expect(Object.keys(item)).toEqual(Object.keys(summary(active[0]!)));
        expect(item).not.toHaveProperty("link");
        expect(item).not.toHaveProperty("station");
      }
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
