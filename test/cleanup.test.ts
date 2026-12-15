import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { type Job, type JobState, type JobStore, newJob } from "../src/store/types.js";
import { exec, git } from "../src/util/exec.js";
import { ensureWorktree } from "../src/workspace.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

describe("per-job cleanup (job_cleanup)", () => {
  let root: string;
  let local: string;
  let origin: string;
  let dataDir: string;
  let store: JobStore;
  let forge: FakeForge;

  beforeEach(async () => {
    root = tempDir();
    ({ origin, local } = await makeRepo(root, { ...SAMPLE_REPO, ".gitignore": "node_modules/\n" }));
    dataDir = join(root, "data");
    store = new SqliteStore(":memory:");
    forge = new FakeForge("acme/app", origin);
  });

  function engine(driver = new ScriptedDriver({})) {
    const config = parseConfig({
      data_dir: dataDir,
      projects: [{ id: "app", forge: "github", repo: "acme/app", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"], holdout: { enabled: false } }],
    });
    return new Engine({ config, store, forge: () => forge, driver: () => driver });
  }

  /** A job in `state` with a worktree, a scratch directory (holding a clone worktree) and `ahead` commits on its branch. */
  async function jobWithFiles(e: Engine, n: number, state: JobState, opts: { ahead?: number; extra?: Partial<Job> } = {}): Promise<Job> {
    const id = `app-${n}`;
    const branch = `codeplant/${n}`;
    const ws = await ensureWorktree(e.ctx.project("app"), dataDir, id, branch);
    for (let i = 0; i < (opts.ahead ?? 0); i++) {
      writeFileSync(join(ws.path, `work-${i}.txt`), `work ${i}\n`);
      await git(ws.path, "add", "-A");
      await git(ws.path, ...ID, "commit", "--quiet", "-m", `work ${i}`);
    }
    mkdirSync(join(dataDir, "scratch", id), { recursive: true });
    await git(local, "worktree", "add", "--quiet", "--detach", join(dataDir, "scratch", id, "review"), ws.baseSha);
    mkdirSync(join(dataDir, "jobs", id), { recursive: true });
    writeFileSync(join(dataDir, "jobs", id, "spec.md"), "spec\n");
    return store.createJob("app", n, { state, branch, worktree: ws.path, base_sha: ws.baseSha, ...opts.extra });
  }

  const worktreeList = () => git(local, "worktree", "list", "--porcelain");
  const branchHead = async (branch: string) => {
    const r = await exec("git", ["rev-parse", "--verify", "--quiet", `refs/heads/${branch}`], { cwd: local });
    return r.code === 0 ? r.stdout.trim() : null;
  };
  const eventTypes = async (id: string) => (await store.listEvents(id)).map((ev) => ev.type);

  it("AC-8 newJob() returns a job with cleaned_at null", () => {
    expect(newJob("app", 1, new Date().toISOString()).cleaned_at).toBeNull();
  });

  it("AC-1 a tick removes a merged job's worktree with ignored files, scratch dir, registration and branch, sets cleaned_at and keeps jobs/<id>", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const job = await jobWithFiles(e, 1, "merged");
    mkdirSync(join(job.worktree!, "node_modules"), { recursive: true });
    writeFileSync(join(job.worktree!, "node_modules", "dep.js"), "ignored\n");

    await e.tick();

    expect(existsSync(job.worktree!)).toBe(false);
    expect(existsSync(join(dataDir, "scratch", job.id))).toBe(false);
    const list = await worktreeList();
    expect(list).not.toContain(job.worktree!);
    expect(list).not.toContain(join(dataDir, "scratch", job.id));
    expect(await branchHead("codeplant/1")).toBeNull();
    expect((await store.getJob(job.id))!.cleaned_at).toBeTruthy();
    expect(readFileSync(join(dataDir, "jobs", job.id, "spec.md"), "utf8")).toBe("spec\n");
  });

  it("AC-2 deletes the branch of a squash-merged job", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    // The branch holds a commit that the base history does not contain (as after a squash merge).
    await jobWithFiles(e, 2, "merged", { ahead: 1 });
    expect(await branchHead("codeplant/2")).not.toBeNull();

    await e.tick();

    expect(await branchHead("codeplant/2")).toBeNull();
  });

  it("AC-3 removes an abandoned job's clean worktree and keeps its branch at the same head", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const job = await jobWithFiles(e, 3, "abandoned", { ahead: 2 });
    const head = await branchHead("codeplant/3");

    await e.tick();

    expect(existsSync(job.worktree!)).toBe(false);
    expect(existsSync(join(dataDir, "scratch", job.id))).toBe(false);
    expect(await branchHead("codeplant/3")).toBe(head);
    expect((await store.getJob(job.id))!.cleaned_at).toBeTruthy();
  });

  it("AC-4 keeps an abandoned job's dirty worktree and records one cleanup_skipped event, also after a second tick", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const job = await jobWithFiles(e, 4, "abandoned", { ahead: 1 });
    writeFileSync(join(job.worktree!, "README.md"), "# changed\n");
    writeFileSync(join(job.worktree!, "notes.txt"), "draft\n");

    await e.tick();
    await e.tick();

    expect(readFileSync(join(job.worktree!, "README.md"), "utf8")).toBe("# changed\n");
    expect(readFileSync(join(job.worktree!, "notes.txt"), "utf8")).toBe("draft\n");
    expect(await branchHead("codeplant/4")).not.toBeNull();
    const skipped = (await store.listEvents(job.id)).filter((ev) => ev.type === "cleanup_skipped");
    expect(skipped).toHaveLength(1);
    expect(skipped[0]!.data.files).toEqual(expect.arrayContaining(["README.md", "notes.txt"]));
    expect((await store.getJob(job.id))!.cleaned_at ?? null).toBeNull();
  });

  it("AC-5 removes a merged job's worktree with a modified tracked file", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const job = await jobWithFiles(e, 5, "merged");
    writeFileSync(join(job.worktree!, "README.md"), "# changed\n");

    await e.tick();

    expect(existsSync(job.worktree!)).toBe(false);
  });

  it("AC-6 deletes a declined job's branch with no commits ahead and keeps a done job's branch with one commit ahead", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const declined = await jobWithFiles(e, 6, "declined");
    const done = await jobWithFiles(e, 7, "done", { ahead: 1 });
    const doneHead = await branchHead("codeplant/7");

    await e.tick();

    expect(existsSync(declined.worktree!)).toBe(false);
    expect(existsSync(done.worktree!)).toBe(false);
    expect(await branchHead("codeplant/6")).toBeNull();
    expect(await branchHead("codeplant/7")).toBe(doneHead);
  });

  it("AC-18 records one event for each removed worktree, scratch directory and branch", async () => {
    setFlag("job_cleanup", true);
    const e = engine();
    const job = await jobWithFiles(e, 8, "merged");

    await e.tick();
    await e.tick();

    const events = await store.listEvents(job.id);
    expect(events.filter((ev) => ev.type === "worktree_removed").map((ev) => ev.data.path)).toEqual([job.worktree]);
    expect(events.filter((ev) => ev.type === "scratch_removed").map((ev) => ev.data.path)).toEqual([join(dataDir, "scratch", job.id)]);
    expect(events.filter((ev) => ev.type === "branch_deleted").map((ev) => ev.data.branch)).toEqual(["codeplant/8"]);
  });

  it("AC-7 a tick keeps the worktree of an abandoned job while its station runs, and the next tick removes it", async () => {
    setFlag("job_cleanup", true);
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let entered = false;
    const driver = new ScriptedDriver({
      grill: async () => {
        entered = true;
        await gate;
      },
    });
    const e = engine(driver);
    forge.addTicket(9, "Something", "body", "alice");
    const first = e.tick();
    while (!entered) await new Promise((r) => setTimeout(r, 10));
    const job = (await store.getJob("app-9"))!;
    expect(existsSync(job.worktree!)).toBe(true);

    // A dashboard cancel while the grill station still runs.
    await store.updateJob(job.id, { state: "abandoned" });
    await e.tick();
    expect(existsSync(job.worktree!)).toBe(true);
    expect((await store.getJob(job.id))!.cleaned_at ?? null).toBeNull();

    release();
    await first;
    // The station's own outcome may move the job; a cancel decides the end state.
    await store.updateJob(job.id, { state: "abandoned" });
    await e.tick();
    expect(existsSync(job.worktree!)).toBe(false);
    expect((await store.getJob(job.id))!.cleaned_at).toBeTruthy();
  });

  it("AC-19 a tick keeps the worktree, scratch directory and branch of an implementing job", async () => {
    const e = engine();
    // depends_on an unfinished job: no station runs, so only the cleanup could touch the files.
    const active = await jobWithFiles(e, 10, "implementing", { ahead: 1, extra: { depends_on: ["app-99"] } });
    const merged = await jobWithFiles(e, 11, "merged");
    const head = await branchHead("codeplant/10");
    const mergedHead = await branchHead("codeplant/11");
    const before = await worktreeList();

    // Flag off: nothing changes, also for the merged job.
    await e.tick();
    expect(await worktreeList()).toBe(before);
    expect(existsSync(merged.worktree!)).toBe(true);
    expect(await branchHead("codeplant/11")).toBe(mergedHead);
    expect(await eventTypes(merged.id)).toEqual([]);
    expect((await store.getJob(merged.id))!.cleaned_at ?? null).toBeNull();

    setFlag("job_cleanup", true);
    await e.tick();
    expect(existsSync(merged.worktree!)).toBe(false);
    expect(existsSync(active.worktree!)).toBe(true);
    expect(existsSync(join(dataDir, "scratch", active.id, "review"))).toBe(true);
    expect(await branchHead("codeplant/10")).toBe(head);
    expect(await worktreeList()).toContain(active.worktree!);
    expect(await eventTypes(active.id)).toEqual([]);
  });
});
