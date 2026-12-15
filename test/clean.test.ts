import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { runClean } from "../src/clean.js";
import { type Config, EXAMPLE_CONFIG, parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { Job, JobState, JobStore } from "../src/store/types.js";
import { git } from "../src/util/exec.js";
import { ensureWorktree } from "../src/workspace.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

const PROJECT = { id: "app", forge: "github", repo: "acme/app", trigger_allowlist: ["alice"], approvers: ["alice"], holdout: { enabled: false } };
const STALL_MINUTES = 60;

describe("codeplant clean (job_cleanup)", () => {
  let root: string;
  let local: string;
  let origin: string;
  let dataDir: string;
  let store: JobStore;
  let config: Config;
  let engine: Engine;
  const start = new Date("2026-12-01T10:00:00Z");

  beforeEach(async () => {
    setFlag("job_cleanup", true);
    root = tempDir();
    ({ origin, local } = await makeRepo(root, SAMPLE_REPO));
    dataDir = join(root, "data");
    store = new SqliteStore(":memory:");
    config = parseConfig({ data_dir: dataDir, projects: [{ ...PROJECT, local_path: local, limits: { stall_minutes: STALL_MINUTES } }] });
    const forge = new FakeForge("acme/app", origin);
    engine = new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}) });
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(start);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  /** A job with a worktree and a scratch directory that moves into `to` at the current (fake) time. */
  async function terminalJob(n: number, to: JobState): Promise<Job> {
    const id = `app-${n}`;
    const ws = await ensureWorktree(engine.ctx.project("app"), dataDir, id, `codeplant/${n}`);
    mkdirSync(join(dataDir, "scratch", id), { recursive: true });
    const job = await store.createJob("app", n, { state: "implementing", branch: `codeplant/${n}`, worktree: ws.path, base_sha: ws.baseSha });
    return engine.ctx.transition(job, to);
  }

  async function clean(dryRun: boolean): Promise<{ lines: string[]; code: number }> {
    const lines: string[] = [];
    const code = await runClean({ config, store, dryRun, print: (l) => lines.push(l) });
    return { lines, code };
  }

  async function snapshot(job: Job) {
    const dirs = (d: string) => (existsSync(join(dataDir, d)) ? readdirSync(join(dataDir, d)).sort() : []);
    return {
      worktrees: await git(local, "worktree", "list", "--porcelain"),
      branches: await git(local, "branch", "--list"),
      worktreeDirs: dirs("worktrees"),
      scratchDirs: dirs("scratch"),
      job: await store.getJob(job.id),
      events: (await store.listEvents(job.id)).length,
    };
  }

  const paths = (lines: string[], prefix: string) =>
    lines
      .filter((l) => l.startsWith(`${prefix} `))
      .map((l) => l.slice(prefix.length + 1))
      .sort();

  it("AC-15 clean --dry-run prints a would remove line for each removal and changes nothing", async () => {
    const job = await terminalJob(1, "merged");
    mkdirSync(join(dataDir, "worktrees", "x"), { recursive: true });
    mkdirSync(join(dataDir, "scratch", "y"), { recursive: true });
    vi.setSystemTime(new Date(start.getTime() + (STALL_MINUTES + 1) * 60_000));

    const before = await snapshot(job);
    const dry = await clean(true);
    expect(await snapshot(job)).toEqual(before);
    expect(dry.code).toBe(0);
    expect(dry.lines.every((l) => l.startsWith("would remove "))).toBe(true);
    expect(paths(dry.lines, "would remove")).toEqual(
      expect.arrayContaining([join(dataDir, "worktrees", job.id), join(dataDir, "worktrees", "x"), join(dataDir, "scratch", job.id), join(dataDir, "scratch", "y")]),
    );

    const real = await clean(false);
    expect(paths(real.lines, "removed")).toEqual(paths(dry.lines, "would remove"));
  });

  it("AC-16 clean removes the job worktree and the orphan directory and exits with code 0", async () => {
    const job = await terminalJob(1, "merged");
    mkdirSync(join(dataDir, "worktrees", "x"), { recursive: true });
    vi.setSystemTime(new Date(start.getTime() + (STALL_MINUTES + 1) * 60_000));

    const { lines, code } = await clean(false);

    expect(code).toBe(0);
    expect(existsSync(join(dataDir, "worktrees", job.id))).toBe(false);
    expect(existsSync(join(dataDir, "worktrees", "x"))).toBe(false);
    expect(lines.sort()).toEqual(
      [
        `removed ${join(dataDir, "worktrees", job.id)}`,
        `removed ${join(dataDir, "scratch", job.id)}`,
        `removed branch codeplant/1`,
        `removed ${join(dataDir, "worktrees", "x")}`,
      ].sort(),
    );
    expect((await store.getJob(job.id))!.cleaned_at).toBeTruthy();
  });

  it("AC-17 clean and clean --dry-run skip a job that became abandoned within stall_minutes", async () => {
    const job = await terminalJob(1, "abandoned");
    vi.setSystemTime(new Date(start.getTime() + 10 * 60_000));
    const worktree = join(dataDir, "worktrees", job.id);

    for (const dryRun of [true, false]) {
      const { lines, code } = await clean(dryRun);
      expect(code).toBe(0);
      expect(existsSync(worktree)).toBe(true);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toMatch(new RegExp(`^skipped ${job.id}: became abandoned 10 minute\\(s\\) ago, less than limits\\.stall_minutes \\(${STALL_MINUTES}\\)`));
    }
    expect((await store.getJob(job.id))!.cleaned_at).toBeFalsy();
  });
});

describe("codeplant clean CLI", () => {
  async function runCli(dir: string, args: string[]): Promise<{ out: string[]; err: string[]; code: number }> {
    const argv = process.argv;
    const exitCode = process.exitCode;
    const log = vi.spyOn(console, "log").mockImplementation(() => {});
    const error = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      process.argv = [argv[0] ?? "node", "codeplant", "-c", join(dir, "config.yml"), ...args];
      process.exitCode = undefined;
      vi.resetModules();
      await import("../src/cli.js");
      await vi.waitFor(() => expect(process.exitCode).toBeDefined());
      return { out: log.mock.calls.map((c) => String(c[0])), err: error.mock.calls.map((c) => String(c[0])), code: Number(process.exitCode) };
    } finally {
      log.mockRestore();
      error.mockRestore();
      process.argv = argv;
      process.exitCode = exitCode;
    }
  }

  function setup(flags: string[]): string {
    const dir = mkdtempSync(join(tmpdir(), "codeplant-clean-"));
    const yml = EXAMPLE_CONFIG.replace("data_dir: ~/.codeplant/data", `data_dir: ${dir}`);
    writeFileSync(join(dir, "config.yml"), `${yml}\nflags: [${flags.join(", ")}]\n`);
    mkdirSync(join(dir, "worktrees", "x"), { recursive: true });
    return dir;
  }

  it("AC-16 codeplant clean --dry-run and codeplant clean report and remove an orphan directory", async () => {
    setFlag("job_cleanup", true);
    const dir = setup(["job_cleanup"]);
    try {
      const orphan = join(dir, "worktrees", "x");
      const dry = await runCli(dir, ["clean", "--dry-run"]);
      expect(dry.code).toBe(0);
      expect(dry.out).toEqual([`would remove ${orphan}`]);
      expect(existsSync(orphan)).toBe(true);

      const real = await runCli(dir, ["clean"]);
      expect(real.code).toBe(0);
      expect(real.out).toEqual([`removed ${orphan}`]);
      expect(existsSync(orphan)).toBe(false);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("codeplant clean refuses to run and changes nothing while job_cleanup is off", async () => {
    const dir = setup([]);
    try {
      const { out, err, code } = await runCli(dir, ["clean"]);
      expect(code).toBe(1);
      expect(out).toEqual([]);
      expect(err).toEqual(["error: unknown command 'clean'"]);
      expect(existsSync(join(dir, "worktrees", "x"))).toBe(true);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
