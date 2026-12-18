import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { EXAMPLE_CONFIG, type Project, ProjectSchema } from "../src/config.js";
import { formatJobsJson, selectJobs, summary, summaryAt } from "../src/jobs.js";
import { priorityClock } from "../src/priority.js";
import { setFlag } from "../src/flags.js";
import {
  activityLabel,
  buildFactory,
  buildStatus,
  collectFactoryStatus,
  type FactoryStatus,
  formatFactoryStatusJson,
  formatFactoryStatusText,
  formatStatusJson,
  formatStatusText,
  type ProjectStatus,
} from "../src/status.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { type Heartbeat, type HeartbeatJob, type JobActivity, type JobPatch, newJob } from "../src/store/types.js";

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
    const aged = summaryAt(priorityClock([GH], NOW));
    expect(proj?.waiting).toEqual([{ ...aged(w), link: "https://github.com/owner/repo/issues/1", commands: ["/approve-spec", "/revise", "/abandon"] }]);
    expect(proj?.in_progress).toEqual([{ ...aged(p), station: "verifying", since: ago(30), running_seconds: 30 }]);
    expect(proj?.recently_finished).toEqual([{ ...aged(f), finished_at: ago(60) }]);
  });
});

function heartbeat(init: Partial<Heartbeat> & { written_ago: number }, now: Date = NOW): Heartbeat {
  const at = (s: number) => new Date(now.getTime() - s * 1000).toISOString();
  const { written_ago, ...rest } = init;
  return { host: "h1", pid: 1, written_at: at(written_ago), last_tick_at: at(written_ago), poll_interval_seconds: 5, jobs: [], ...rest };
}
const listed = (job_id: string, started_ago: number, station = "implementing", now: Date = NOW): HeartbeatJob => ({
  job_id,
  station,
  started_at: new Date(now.getTime() - started_ago * 1000).toISOString(),
});
/** Local noon, so a tick a few minutes earlier is on the same local day in every time zone. */
const LOCAL_NOON = new Date(2026, 5, 1, 12, 0, 0);

describe("factory activity (factory_activity on)", () => {
  it("AC-15 a heartbeat with a 5 s recorded interval written 20 s ago is not running although the config says 60", () => {
    setFlag("factory_activity", true);
    const view = buildFactory([heartbeat({ written_ago: 20, poll_interval_seconds: 5 })], NOW);
    expect(view.factory.running).toBe(false);
    expect(view.factory.poll_interval_seconds).toBe(5);
    expect(buildFactory([heartbeat({ written_ago: 14, poll_interval_seconds: 5 })], NOW).factory.running).toBe(true);
  });

  it("AC-16 one stale and one fresh record: running is true and last_tick_at comes from the fresh record", () => {
    setFlag("factory_activity", true);
    const stale = heartbeat({ host: "old", pid: 7, written_ago: 600, poll_interval_seconds: 60 });
    const fresh = heartbeat({ host: "new", pid: 8, written_ago: 20, poll_interval_seconds: 60, jobs: [listed("p1-1", 90)] });
    const view = buildFactory([stale, fresh], NOW);
    expect(view.factory).toEqual({ running: true, last_tick_at: ago(20), pid: 8, host: "new", poll_interval_seconds: 60 });
    expect([...view.working.keys()]).toEqual(["p1-1"]);
  });

  it("AC-14 a heartbeat older than 3 × its recorded interval is not running", () => {
    setFlag("factory_activity", true);
    const old = heartbeat({ written_ago: 181, poll_interval_seconds: 60, jobs: [listed("p1-1", 300)] });
    const view = buildFactory([old], NOW);
    expect(view.factory).toEqual({ running: false, last_tick_at: ago(181), pid: 1, host: "h1", poll_interval_seconds: 60 });
    expect(view.working.size).toBe(0);
    expect(buildFactory([], NOW).factory).toEqual({ running: false, last_tick_at: null, pid: null, host: null, poll_interval_seconds: null });
  });

  it("AC-12 a job listed in a fresh heartbeat has activity working", () => {
    setFlag("factory_activity", true);
    const j = job(1, { state: "implementing" });
    const view = buildFactory([heartbeat({ written_ago: 2, jobs: [listed(j.id, 720)] })], NOW);
    const item = only(buildStatus([GH], [j], new Map(), NOW, view)).in_progress[0];
    expect(item).toMatchObject({ activity: "working", queued_reason: null, working_seconds: 720 });
  });

  it("AC-13 a job not listed with queued_reason review_queue has activity queued and queued_reason review_queue", () => {
    setFlag("factory_activity", true);
    const j = job(1, { state: "implementing", queued_reason: "review_queue" });
    const view = buildFactory([heartbeat({ written_ago: 2 })], NOW);
    const item = only(buildStatus([GH], [j], new Map(), NOW, view)).in_progress[0];
    expect(item).toMatchObject({ activity: "queued", queued_reason: "review_queue", reason: "review queue full" });
  });

  it("AC-13 the dependency reason names the first dependency that is not merged", () => {
    setFlag("factory_activity", true);
    const a = job(1, { state: "merged" });
    const b = job(2, { state: "in_review" });
    const j = job(3, { state: "grilling", depends_on: [a.id, b.id], queued_reason: "dependency" });
    const view = buildFactory([heartbeat({ written_ago: 2 })], NOW);
    const item = only(buildStatus([GH], [a, b, j], new Map(), NOW, view)).in_progress.find((x) => x.id === j.id);
    expect(item).toMatchObject({ activity: "queued", queued_reason: "dependency", reason: `waiting for ${b.id} to merge` });
  });

  it("AC-14 an active job that is not waiting on a human has activity factory_not_running when the heartbeat is stale", () => {
    setFlag("factory_activity", true);
    const j = job(1, { state: "implementing", queued_reason: "budget" });
    const m = job(2, { state: "queued_for_merge" });
    const view = buildFactory([heartbeat({ written_ago: 181, poll_interval_seconds: 60, jobs: [listed(j.id, 300)] })], NOW);
    const s = only(buildStatus([GH], [j, m], new Map(), NOW, view));
    expect(s.in_progress.map((x) => x.activity)).toEqual(["factory_not_running", "factory_not_running"]);
    expect(s.in_progress[0]?.queued_reason).toBe("budget");
  });

  it("AC-16 a job listed only in the fresh record is working", () => {
    setFlag("factory_activity", true);
    const a = job(1, { state: "implementing" });
    const b = job(2, { state: "planning" });
    const stale = heartbeat({ host: "old", written_ago: 600, poll_interval_seconds: 60, jobs: [listed(b.id, 900, "planning")] });
    const fresh = heartbeat({ host: "new", written_ago: 20, poll_interval_seconds: 60, jobs: [listed(a.id, 60)] });
    const s = only(buildStatus([GH], [a, b], new Map(), NOW, buildFactory([stale, fresh], NOW)));
    expect(s.in_progress.find((x) => x.id === a.id)?.activity).toBe("working");
    expect(s.in_progress.find((x) => x.id === b.id)).toMatchObject({ activity: "queued", reason: "waiting for the next tick" });
  });

  it("AC-17 a runnable job with no reason shows waiting for the next tick and a queued_for_merge job shows in the merge queue", () => {
    setFlag("factory_activity", true);
    const runnable = job(1, { state: "grilling" });
    const merge = job(2, { state: "queued_for_merge" });
    const view = buildFactory([heartbeat({ written_ago: 2 })], NOW);
    const s = only(buildStatus([GH], [runnable, merge], new Map(), NOW, view));
    expect(s.in_progress.find((x) => x.id === runnable.id)).toMatchObject({ activity: "queued", queued_reason: null, reason: "waiting for the next tick" });
    expect(s.in_progress.find((x) => x.id === merge.id)).toMatchObject({ activity: "queued", queued_reason: null, reason: "in the merge queue" });
  });

  it("AC-18 a job in awaiting_spec_approval with no fresh heartbeat stays in the waiting group with no activity", () => {
    setFlag("factory_activity", true);
    const waiting = job(1, { state: "awaiting_approval" });
    const finished = job(2, { state: "merged" });
    const ts = new Map([[finished.id, ago(60)]]);
    const view = buildFactory([heartbeat({ written_ago: 600, poll_interval_seconds: 60 })], NOW);
    const withView = only(buildStatus([GH], [waiting, finished], ts, NOW, view));
    expect(withView).toEqual(only(buildStatus([GH], [waiting, finished], ts, NOW)));
    expect(withView.waiting.map((w) => w.id)).toEqual([waiting.id]);
    expect(withView.waiting[0]).not.toHaveProperty("activity");
  });

  it("AC-12 status --json prints an object with factory.running true, last_tick_at, pid, host and poll_interval_seconds", () => {
    setFlag("factory_activity", true);
    const j = job(1, { state: "implementing" });
    const view = buildFactory([heartbeat({ host: "box", pid: 42, written_ago: 3, jobs: [listed(j.id, 30)] })], NOW);
    const projects = buildStatus([GH], [j], new Map(), NOW, view);
    const out = formatFactoryStatusJson(view.factory, projects);
    expect(out).toBe(`${JSON.stringify({ factory: view.factory, projects }, null, 2)}\n`);
    const parsed = JSON.parse(out) as { factory: FactoryStatus; projects: ProjectStatus[] };
    expect(parsed.factory).toEqual({ running: true, last_tick_at: ago(3), pid: 42, host: "box", poll_interval_seconds: 5 });
    expect(parsed.projects[0]?.in_progress[0]?.activity).toBe("working");
  });
});

describe("factory status text (factory_activity on)", () => {
  const at = (s: number) => new Date(LOCAL_NOON.getTime() - s * 1000).toISOString();

  it("AC-19 a stale heartbeat in local mode prints factory not running since <time> and a warning that names codeplant start", () => {
    setFlag("factory_activity", true);
    const view = buildFactory([heartbeat({ written_ago: 1200, poll_interval_seconds: 60 }, LOCAL_NOON)], LOCAL_NOON);
    const lines = formatFactoryStatusText(view, buildStatus([GH], [], new Map(), LOCAL_NOON, view), "local", LOCAL_NOON).split("\n");
    expect(lines[0]).toBe("factory not running since 11:40");
    expect(lines[1]).toContain("warning");
    expect(lines[1]).toContain("codeplant start");
    expect(lines[2]).toBe("p1");
  });

  it("AC-20 a stale heartbeat with database_url set prints a warning that names codeplant serve", () => {
    setFlag("factory_activity", true);
    const view = buildFactory([heartbeat({ written_ago: 1200, poll_interval_seconds: 60 }, LOCAL_NOON)], LOCAL_NOON);
    const lines = formatFactoryStatusText(view, [], "serve", LOCAL_NOON).split("\n");
    expect(lines[1]).toContain("codeplant serve");
    expect(lines[1]).not.toContain("codeplant start");
  });

  it("AC-21 no heartbeat record prints factory has not run yet and a warning with the start command", () => {
    setFlag("factory_activity", true);
    const view = buildFactory([], LOCAL_NOON);
    const lines = formatFactoryStatusText(view, [], "local", LOCAL_NOON).split("\n");
    expect(lines[0]).toBe("factory has not run yet");
    expect(lines[1]).toContain("codeplant start");
  });

  it("AC-22 a fresh heartbeat 20 s ago prints factory running (last tick 20 s ago), no warning, working for and queued: review queue full", () => {
    setFlag("factory_activity", true);
    const work = job(1, { state: "implementing" });
    const held = job(2, { state: "grilling", queued_reason: "review_queue" });
    const view = buildFactory(
      [heartbeat({ written_ago: 20, poll_interval_seconds: 60, jobs: [listed(work.id, 720, "implementing", LOCAL_NOON)] }, LOCAL_NOON)],
      LOCAL_NOON,
    );
    const out = formatFactoryStatusText(view, buildStatus([GH], [work, held], new Map(), LOCAL_NOON, view), "local", LOCAL_NOON);
    const lines = out.split("\n");
    expect(lines[0]).toBe("factory running (last tick 20 s ago)");
    expect(out).not.toContain("warning");
    expect(lines[1]).toBe("p1");
    expect(lines.find((l) => l.includes(work.id))).toBe(`    ${work.id}  p1 (aged from p2)  implementing  working for 12m`);
    expect(lines.find((l) => l.includes(held.id))).toBe(`    ${held.id}  p1 (aged from p2)  grilling  queued: review queue full`);
    expect(out.endsWith("\n")).toBe(true);
  });

  it("AC-23 a last tick on an earlier day prints the date as well as the time", () => {
    setFlag("factory_activity", true);
    const view = buildFactory([heartbeat({ written_ago: 3 * 24 * 3600, poll_interval_seconds: 60 }, LOCAL_NOON)], LOCAL_NOON);
    expect(view.factory.last_tick_at).toBe(at(3 * 24 * 3600));
    const first = formatFactoryStatusText(view, [], "local", LOCAL_NOON).split("\n")[0];
    expect(first).toBe("factory not running since 2026-05-29 12:00");
  });

  it("AC-18 a waiting job still shows in the waiting group in text output", () => {
    setFlag("factory_activity", true);
    const waiting = job(1, { state: "awaiting_approval" });
    const view = buildFactory([], LOCAL_NOON);
    const out = formatFactoryStatusText(view, buildStatus([GH], [waiting], new Map(), LOCAL_NOON, view), "local", LOCAL_NOON);
    const [, groups] = out.split("p1\n");
    expect(groups?.split("  in progress:")[0]).toContain(`    ${waiting.id}  p1 (aged from p2)  awaiting_approval`);
    expect(groups).toContain("nothing in progress");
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

  /** A config with `factory_activity` on: the CLI loads a fresh flags module, so setFlag() does not reach it. */
  function activityConfig(dir: string): void {
    writeFileSync(
      join(dir, "config.yml"),
      EXAMPLE_CONFIG.replace("data_dir: ~/.codeplant/data", `data_dir: ${dir}`).replace(/^# flags: .*$/m, "flags: [factory_activity]"),
    );
  }
  const secondsAgo = (s: number) => new Date(Date.now() - s * 1000).toISOString();
  const liveHeartbeat = (written_ago: number, poll_interval_seconds: number, jobs: HeartbeatJob[] = []): Heartbeat => ({
    host: "box",
    pid: 4242,
    written_at: secondsAgo(written_ago),
    last_tick_at: secondsAgo(written_ago),
    poll_interval_seconds,
    jobs,
  });

  it("AC-12 codeplant status --json with factory_activity on prints { factory, projects } with a working job (CLI, seeded SqliteStore heartbeat)", async () => {
    setFlag("factory_activity", true);
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-activity-"));
    try {
      activityConfig(dir);
      const seed = new SqliteStore(join(dir, "codeplant.db"));
      const work = await seed.createJob("my-app", 1, { state: "implementing" });
      const held = await seed.createJob("my-app", 2, { state: "grilling", queued_reason: "review_queue" });
      await seed.writeHeartbeat(liveHeartbeat(2, 60, [{ job_id: work.id, station: "implementing", started_at: secondsAgo(30) }]));
      await seed.close();

      const { out } = await runCli(dir, ["status", "--json"]);
      const parsed = JSON.parse(out) as { factory: FactoryStatus; projects: ProjectStatus[] };
      expect(parsed.factory).toMatchObject({ running: true, pid: 4242, host: "box", poll_interval_seconds: 60 });
      expect(typeof parsed.factory.last_tick_at).toBe("string");
      const items = parsed.projects[0]?.in_progress ?? [];
      expect(items.find((j) => j.id === work.id)?.activity).toBe("working");
      expect(items.find((j) => j.id === held.id)).toMatchObject({ activity: "queued", queued_reason: "review_queue" });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC-15 codeplant status --json uses the recorded interval, not the config poll_interval_seconds of 60 (CLI)", async () => {
    setFlag("factory_activity", true);
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-interval-"));
    try {
      activityConfig(dir);
      const seed = new SqliteStore(join(dir, "codeplant.db"));
      const j = await seed.createJob("my-app", 1, { state: "implementing" });
      await seed.writeHeartbeat(liveHeartbeat(20, 5));
      await seed.close();

      const parsed = JSON.parse((await runCli(dir, ["status", "--json"])).out) as { factory: FactoryStatus; projects: ProjectStatus[] };
      expect(parsed.factory.running).toBe(false);
      expect(parsed.projects[0]?.in_progress.find((x) => x.id === j.id)?.activity).toBe("factory_not_running");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC-19 codeplant status in local mode with a stale heartbeat names codeplant start (CLI)", async () => {
    setFlag("factory_activity", true);
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-stale-"));
    try {
      activityConfig(dir);
      const seed = new SqliteStore(join(dir, "codeplant.db"));
      await seed.writeHeartbeat(liveHeartbeat(3600, 60));
      await seed.close();

      const lines = (await runCli(dir, ["status"])).out.split("\n");
      expect(lines[0]).toMatch(/^factory not running since (\d{4}-\d{2}-\d{2} )?\d{2}:\d{2}$/);
      expect(lines[1]).toContain("codeplant start");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC-21 codeplant status with an empty heartbeat table prints factory has not run yet (CLI)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-none-"));
    try {
      activityConfig(dir);
      const lines = (await runCli(dir, ["status"])).out.split("\n");
      expect(lines[0]).toBe("factory has not run yet");
      expect(lines[1]).toContain("codeplant start");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("AC-18 codeplant status with factory_activity on keeps an awaiting job in the waiting group (CLI)", async () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-waiting-"));
    try {
      activityConfig(dir);
      const seed = new SqliteStore(join(dir, "codeplant.db"));
      const waiting = await seed.createJob("my-app", 1, { state: "awaiting_approval" });
      await seed.close();

      const out = (await runCli(dir, ["status"])).out;
      expect(out.split("\n")[0]).toBe("factory has not run yet");
      const waitingGroup = out.split("  waiting on you:")[1]?.split("  in progress:")[0];
      expect(waitingGroup).toContain(`${waiting.id}  p2  awaiting_approval`);
      expect(out).toContain("nothing in progress");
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

describe("job activity in status (factory_activity on)", () => {
  const LIMITS = { quiet_minutes: 10, stall_minutes: 20 };
  const act = (lastAgo: number, stationAgo: number, action = "editing src/verify.ts", now: Date = NOW): JobActivity => ({
    at: new Date(now.getTime() - lastAgo * 1000).toISOString(),
    action,
    message_count: 3,
    station_started_at: new Date(now.getTime() - stationAgo * 1000).toISOString(),
    verify_check: null,
  });
  const limited = project("p1", { limits: LIMITS });

  it("AC-15 last activity 11 minutes ago with quiet_minutes 10 and stall_minutes 20 gives the quiet label", () => {
    setFlag("factory_activity", true);
    expect(activityLabel(act(11 * 60, 30 * 60), LIMITS, NOW)).toBe("quiet");
    expect(activityLabel(act(10 * 60, 30 * 60), LIMITS, NOW)).toBe("quiet");
  });

  it("AC-14 last activity 21 minutes ago gives stalled, and 20 seconds ago gives active", () => {
    setFlag("factory_activity", true);
    expect(activityLabel(act(21 * 60, 30 * 60), LIMITS, NOW)).toBe("stalled");
    expect(activityLabel(act(20 * 60, 30 * 60), LIMITS, NOW)).toBe("stalled");
    expect(activityLabel(act(20, 30 * 60), LIMITS, NOW)).toBe("active");
    expect(activityLabel(act(11 * 60, 30 * 60), { stall_minutes: 20 }, NOW)).toBe("quiet");
  });

  it("AC-14 the status --json job object has station, station_seconds, last_activity_seconds, last_action and label", () => {
    setFlag("factory_activity", true);
    const j = job(1, { state: "implementing", activity: act(20, 18 * 60) });
    const view = buildFactory([heartbeat({ written_ago: 2, jobs: [listed(j.id, 18 * 60)] })], NOW);
    const json = JSON.parse(formatFactoryStatusJson(view.factory, buildStatus([limited], [j], new Map(), NOW, view))) as {
      projects: ProjectStatus[];
    };
    expect(json.projects[0]?.in_progress[0]).toMatchObject({
      station: "implementing",
      station_seconds: 18 * 60,
      last_activity_seconds: 20,
      last_action: "editing src/verify.ts",
      label: "active",
    });
  });

  it("AC-14 a job with activity null has none of the new fields", () => {
    setFlag("factory_activity", true);
    const j = job(1, { state: "implementing", activity: null });
    const view = buildFactory([heartbeat({ written_ago: 2, jobs: [listed(j.id, 60)] })], NOW);
    const item = only(buildStatus([limited], [j], new Map(), NOW, view)).in_progress[0]!;
    for (const key of ["station_seconds", "last_activity_seconds", "last_action", "label"]) expect(item).not.toHaveProperty(key);
    const withActivity = job(2, { state: "implementing", activity: act(20, 60) });
    const flagOff = only(buildStatus([limited], [withActivity], new Map(), NOW)).in_progress[0]!;
    expect(flagOff).not.toHaveProperty("label");
  });

  it("AC-13 the text line shows implementing, 18 min, last activity 20 s ago and editing src/verify.ts", () => {
    setFlag("factory_activity", true);
    const j = job(1, { state: "implementing", activity: act(20, 18 * 60) });
    const view = buildFactory([heartbeat({ written_ago: 2, jobs: [listed(j.id, 18 * 60)] })], NOW);
    const out = formatFactoryStatusText(view, buildStatus([limited], [j], new Map(), NOW, view), "local", NOW);
    expect(out.split("\n").find((l) => l.includes(j.id))).toBe(`    ${j.id}  p1 (aged from p2)  implementing  18 min  last activity 20 s ago  editing src/verify.ts`);
    const long = job(2, { state: "implementing", activity: act(5, 2 * 3600 + 5 * 60) });
    const out2 = formatFactoryStatusText(view, buildStatus([limited], [long], new Map(), NOW, view), "local", NOW);
    expect(out2).toContain(`${long.id}  p1 (aged from p2)  implementing  2 h 5 min  last activity 5 s ago  editing src/verify.ts`);
  });

  it("AC-15 the status text shows the quiet label and the job state in the store is unchanged", async () => {
    setFlag("factory_activity", true);
    const dir = mkdtempSync(join(tmpdir(), "codeplant-status-quiet-"));
    const store = new SqliteStore(join(dir, "codeplant.db"));
    try {
      const j = await store.createJob("p1", 1, { state: "implementing", activity: act(11 * 60, 25 * 60) });
      await store.writeHeartbeat(heartbeat({ written_ago: 2, poll_interval_seconds: 60, jobs: [listed(j.id, 25 * 60)] }));
      const before = await store.getJob(j.id);
      const { view, projects } = await collectFactoryStatus(store, [limited], NOW);
      const out = formatFactoryStatusText(view, projects, "local", NOW);
      expect(out.split("\n").find((l) => l.includes(j.id))).toBe(
        `    ${j.id}  p2  implementing  25 min  last activity 11 min ago  editing src/verify.ts  quiet`,
      );
      expect(projects[0]?.in_progress[0]?.label).toBe("quiet");
      expect(await store.getJob(j.id)).toEqual(before);
      expect(before?.state).toBe("implementing");
    } finally {
      await store.close();
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
