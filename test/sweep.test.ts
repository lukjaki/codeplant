import { existsSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { sweep } from "../src/engine/sweep.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { Job, JobState, JobStore } from "../src/store/types.js";
import { git } from "../src/util/exec.js";
import { ensureWorktree } from "../src/workspace.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

const PROJECT = { id: "app", forge: "github", repo: "acme/app", trigger_allowlist: ["alice"], approvers: ["alice"], holdout: { enabled: false } };

describe("sweep (job_cleanup)", () => {
  let root: string;
  let local: string;
  let origin: string;
  let dataDir: string;
  let store: JobStore;
  let forge: FakeForge;
  let logs: string[];

  beforeEach(async () => {
    root = tempDir();
    ({ origin, local } = await makeRepo(root, SAMPLE_REPO));
    dataDir = join(root, "data");
    store = new SqliteStore(":memory:");
    forge = new FakeForge("acme/app", origin);
    logs = [];
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  function engine(extra: Record<string, unknown> = {}) {
    const config = parseConfig({ data_dir: dataDir, projects: [{ ...PROJECT, local_path: local }], ...extra });
    return new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}), log: (m) => logs.push(m) });
  }

  /** A job in `state` with a worktree and a scratch directory. */
  async function jobWithFiles(e: Engine, n: number, state: JobState, extra: Partial<Job> = {}): Promise<Job> {
    const id = `app-${n}`;
    const ws = await ensureWorktree(e.ctx.project("app"), dataDir, id, `codeplant/${n}`);
    mkdirSync(join(dataDir, "scratch", id), { recursive: true });
    return store.createJob("app", n, { state, branch: `codeplant/${n}`, worktree: ws.path, base_sha: ws.baseSha, ...extra });
  }

  /** A job with a spec and an agent log that moved into `state` at the current (fake) time. */
  async function terminalJobWithRuns(e: Engine, n: number): Promise<Job> {
    const job = await store.createJob("app", n, { state: "implementing", cleaned_at: new Date().toISOString() });
    mkdirSync(join(dataDir, "jobs", job.id, "runs", "001-implement"), { recursive: true });
    writeFileSync(join(dataDir, "jobs", job.id, "runs", "001-implement", "agent.log"), "log\n");
    writeFileSync(join(dataDir, "jobs", job.id, "spec.md"), "spec\n");
    return e.ctx.transition(job, "merged");
  }

  it("AC-14 data_retention_days is absent without the setting and keeps the given number", () => {
    const base = { data_dir: dataDir, projects: [{ ...PROJECT, local_path: "/tmp/app" }] };
    expect(parseConfig(base).data_retention_days).toBeUndefined();
    expect(parseConfig({ ...base, data_retention_days: 7 }).data_retention_days).toBe(7);
    expect(() => parseConfig({ ...base, data_retention_days: -1 })).toThrow(/data_retention_days/);
  });

  it("AC-9 the sweep removes orphan directories and keeps active and merge queue directories", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const active = await jobWithFiles(e, 1, "implementing");
    mkdirSync(join(dataDir, "worktrees", "x"), { recursive: true });
    mkdirSync(join(dataDir, "scratch", "x"), { recursive: true });
    mkdirSync(join(dataDir, "scratch", "merge-app"), { recursive: true });

    const removals = await sweep(e.ctx);

    expect(existsSync(join(dataDir, "worktrees", "x"))).toBe(false);
    expect(existsSync(join(dataDir, "scratch", "x"))).toBe(false);
    expect(removals.map((r) => r.kind).sort()).toEqual(["orphan_scratch", "orphan_worktree"]);
    expect(logs.some((l) => l.includes(join(dataDir, "worktrees", "x")))).toBe(true);
    expect(logs.some((l) => l.includes(join(dataDir, "scratch", "x")))).toBe(true);
    expect(existsSync(active.worktree!)).toBe(true);
    expect(existsSync(join(dataDir, "scratch", active.id))).toBe(true);
    expect(existsSync(join(dataDir, "scratch", "merge-app"))).toBe(true);
    expect(await git(local, "worktree", "list")).toContain(active.worktree!);
  });

  it("AC-10 the sweep deletes an unregistered worktree directory and prunes a stale registration", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const orphan = join(dataDir, "worktrees", "x");
    mkdirSync(orphan, { recursive: true });
    writeFileSync(join(orphan, "half-created.txt"), "x\n");
    const stale = join(root, "gone");
    await git(local, "worktree", "add", "--quiet", "--detach", stale, "HEAD");
    rmSync(stale, { recursive: true, force: true });
    expect(await git(local, "worktree", "list")).toContain(stale);

    await sweep(e.ctx);

    expect(existsSync(orphan)).toBe(false);
    expect(logs.some((l) => l.includes(orphan) && l.includes("fallback delete") && l.includes("without git"))).toBe(true);
    expect(await git(local, "worktree", "list")).not.toContain(stale);
  });

  it("AC-10 the sweep removes an orphan registered worktree with git", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const orphan = join(dataDir, "worktrees", "y");
    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    await git(local, "worktree", "add", "--quiet", "--detach", orphan, "HEAD");

    const removals = await sweep(e.ctx);

    expect(existsSync(orphan)).toBe(false);
    expect(removals).toEqual([{ job_id: null, kind: "orphan_worktree", path: orphan, fallback: false }]);
    expect(await git(local, "worktree", "list")).not.toContain(orphan);
  });

  it("AC-11 the first tick sweeps and a further sweep runs once an hour", async () => {
    setFlag("job_cleanup", true);
    vi.useFakeTimers({ toFake: ["Date"] });
    const start = new Date("2026-12-01T10:00:00Z");
    vi.setSystemTime(start);
    const e = engine();
    const done = await jobWithFiles(e, 2, "merged");

    await e.tick();
    expect(existsSync(done.worktree!)).toBe(false);
    expect((await store.getJob(done.id))!.cleaned_at).toBeTruthy();

    const orphan = join(dataDir, "worktrees", "y");
    mkdirSync(orphan, { recursive: true });
    vi.setSystemTime(new Date(start.getTime() + 30 * 60_000));
    await e.tick();
    expect(existsSync(orphan)).toBe(true);

    vi.setSystemTime(new Date(start.getTime() + 61 * 60_000));
    await e.tick();
    expect(existsSync(orphan)).toBe(false);
  });

  it("AC-11 with the flag off a tick does not sweep", async () => {
    const e = engine();
    const orphan = join(dataDir, "worktrees", "y");
    mkdirSync(orphan, { recursive: true });

    await e.tick();

    expect(existsSync(orphan)).toBe(true);
  });

  it("AC-12 the sweep deletes runs of jobs past data_retention_days and keeps the spec", async () => {
    setFlag("job_cleanup", true);
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2026-12-15T12:00:00Z");
    const e = engine({ data_retention_days: 7 });
    vi.setSystemTime(new Date(now.getTime() - 8 * 86_400_000));
    const a = await terminalJobWithRuns(e, 3);
    vi.setSystemTime(new Date(now.getTime() - 6 * 86_400_000));
    const b = await terminalJobWithRuns(e, 4);
    vi.setSystemTime(now);

    const removals = await sweep(e.ctx);

    expect(existsSync(join(dataDir, "jobs", a.id, "runs"))).toBe(false);
    expect(existsSync(join(dataDir, "jobs", a.id, "spec.md"))).toBe(true);
    expect(existsSync(join(dataDir, "jobs", b.id, "runs"))).toBe(true);
    expect(removals).toEqual([{ job_id: a.id, kind: "runs", path: join(dataDir, "jobs", a.id, "runs") }]);
    expect((await store.listEvents(a.id)).filter((ev) => ev.type === "runs_removed")).toHaveLength(1);
  });

  it("AC-13 without data_retention_days the sweep keeps runs of old jobs", async () => {
    setFlag("job_cleanup", true);
    vi.useFakeTimers({ toFake: ["Date"] });
    const now = new Date("2026-12-15T12:00:00Z");
    const e = engine();
    vi.setSystemTime(new Date(now.getTime() - 400 * 86_400_000));
    const old = await terminalJobWithRuns(e, 5);
    vi.setSystemTime(now);

    await sweep(e.ctx);

    expect(existsSync(join(dataDir, "jobs", old.id, "runs"))).toBe(true);
  });
});
