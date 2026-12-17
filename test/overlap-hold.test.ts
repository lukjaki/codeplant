import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { RecipeSchema } from "../src/recipe.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { Job, JobState, JobStore } from "../src/store/types.js";
import { matchesAny } from "../src/util/glob.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** Hold a job whose plan changes the same files as a started job (ticket #47). */
describe("overlap hold", () => {
  let store: JobStore;
  let root: string;

  beforeEach(() => {
    root = tempDir();
    store = new SqliteStore(":memory:");
  });

  function engine(projects: string[] = ["app"], opts: { limits?: Record<string, number>; now?: () => Date } = {}) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      max_concurrent_jobs: 10,
      projects: projects.map((id) => ({
        id,
        repo: `acme/${id}`,
        local_path: join(root, id),
        trigger_allowlist: ["alice"],
        approvers: ["alice"],
        ...(opts.limits ? { limits: opts.limits } : {}),
      })),
    });
    const forge = new FakeForge("acme/app", join(root, "origin"));
    return new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}), ...(opts.now ? { now: opts.now } : {}) });
  }

  /** Writes a valid stored plan whose steps change `files`. */
  function writePlan(e: Engine, job: Job, files: string[]) {
    writeSteps(e, job, files.map((f) => ({ files: [f], covers: [] })));
  }

  /** Writes a valid stored plan with one step for each entry, with its files and covered criteria. */
  function writeSteps(e: Engine, job: Job, plan: { files: string[]; covers: string[] }[]) {
    const dir = e.ctx.jobDir(job);
    mkdirSync(dir, { recursive: true });
    const steps = plan
      .map((st, i) => {
        const files = st.files.map((f) => `      - "${f}"\n`).join("");
        const covers = st.covers.length ? `    covers: [${st.covers.join(", ")}]\n` : "";
        return `  - id: S${i + 1}\n    description: step ${i + 1}\n    files:\n${files}${covers}`;
      })
      .join("");
    const md = `---\ncontract: codeplant/0.1\napproach: change files\nsteps:\n${steps}size:\n  files: ${plan.length}\n  est_lines: 10\n---\n\n# Plan\n`;
    writeFileSync(join(dir, "plan.md"), md);
  }

  /** A worktree whose recipe lists `shared` under scheduling.shared_files. */
  function worktreeWithShared(name: string, shared: string[]): string {
    const dir = join(root, "wt", name);
    mkdirSync(join(dir, ".codeplant"), { recursive: true });
    const list = shared.map((f) => `"${f}"`).join(", ");
    writeFileSync(join(dir, ".codeplant", "recipe.yml"), `contract: codeplant/0.1\ncommands:\n  test: pnpm test\nscheduling:\n  shared_files: [${list}]\n`);
    return dir;
  }

  async function makeJob(e: Engine, project: string, n: number, fields: Partial<Job>, files?: string[]): Promise<Job> {
    const job = await store.createJob(project, n, fields);
    if (files) writePlan(e, job, files);
    return job;
  }

  const job = async (id: string) => (await store.getJob(id))!;
  const held = async (id: string) => (await store.listEvents(id)).filter((ev) => ev.type === "held");
  const picked = async (e: Engine) => (await e.runnable()).map((j) => j.id);

  /** Job A has started Implement; job B wants to start it. */
  async function pair(e: Engine, a: string[], b: string[], aState: JobState = "implementing") {
    await makeJob(e, "app", 1, { state: aState, implement_runs: 1 }, a);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, b);
  }

  it("AC-1 job B with implement_runs 0 is not picked and is held with queued reason file_overlap and the text \"waits for <A>: both change src/cli.ts\"", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    await pair(e, ["src/cli.ts", "src/a.ts"], ["src/b.ts", "src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    const b = await job("app-2");
    expect(b.queued_reason).toBe("file_overlap");
    expect(b.note).toBe("waits for app-1: both change src/cli.ts");
    expect((await held("app-2"))[0]!.data).toMatchObject({ reason: "file_overlap", text: "waits for app-1: both change src/cli.ts" });
  });

  it("AC-2 with factory_activity on, two ticks write exactly one held event with holder A and all overlapping files", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    await pair(e, ["src/x.ts", "src/cli.ts", "src/y.ts"], ["src/y.ts", "src/cli.ts", "src/z.ts"]);
    await e.runnable();
    await e.runnable();
    const events = await held("app-2");
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toMatchObject({ reason: "file_overlap", holder: "app-1", files: ["src/y.ts", "src/cli.ts"], text: "waits for app-1: both change src/y.ts" });
  });

  it("AC-3 with factory_activity off, job B's note is \"waits for <A>: both change src/cli.ts\"", async () => {
    const e = engine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    const b = await job("app-2");
    expect(b.note).toBe("waits for app-1: both change src/cli.ts");
    expect(b.queued_reason ?? null).toBeNull();
    expect(await held("app-2")).toHaveLength(0);
  });

  it("AC-20 without the removed flag, plans with no shared file hold no job and write no overlap event, and overlapping plans hold job B", async () => {
    setFlag("factory_activity", true);
    const e = engine(["app", "other"]);
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 1 }, ["src/a.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, ["src/b.ts"]);
    expect((await picked(e)).sort()).toEqual(["app-1", "app-2"]);
    const b = await job("app-2");
    expect(b.queued_reason ?? null).toBeNull();
    expect(b.note ?? null).toBeNull();
    const types = (await store.listEvents("app-2")).map((ev) => ev.type);
    expect(types).not.toContain("held");
    expect(types).not.toContain("overlap_held");
    expect(types).not.toContain("overlap_override");

    // The hold is always on now: no setFlag call is needed for an overlap to hold job B.
    await makeJob(e, "other", 1, { state: "implementing", implement_runs: 1 }, ["src/cli.ts"]);
    await makeJob(e, "other", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect(await picked(e)).not.toContain("other-2");
    expect((await job("other-2")).queued_reason).toBe("file_overlap");
  });

  for (const end of ["merged", "done", "abandoned", "declined"] as const) {
    it(`AC-4 job B starts in the tick after job A becomes ${end}`, async () => {
      const e = engine();
      await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
      expect(await picked(e)).toEqual(["app-1"]);
      await store.updateJob("app-1", { state: end });
      expect(await picked(e)).toEqual(["app-2"]);
      expect((await job("app-2")).note).toBeNull();
    });
  }

  it("AC-4 with factory_activity on, job B starts and its queued reason is cleared when job A merges", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
    await e.runnable();
    await store.updateJob("app-1", { state: "merged" });
    expect(await picked(e)).toEqual(["app-2"]);
    const b = await job("app-2");
    expect(b.note).toBeNull();
    expect(b.queued_reason).toBeNull();
  });

  it("AC-5 job A escalated with implement_runs > 0 still holds job B", async () => {
    const e = engine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"], "escalated");
    expect(await picked(e)).toEqual([]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/cli.ts");
  });

  it("AC-6 a job in project Q does not hold a job in project P", async () => {
    const e = engine(["p", "q"]);
    await makeJob(e, "q", 1, { state: "implementing", implement_runs: 1 }, ["src/cli.ts"]);
    await makeJob(e, "p", 1, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect((await picked(e)).sort()).toEqual(["p-1", "q-1"]);
    expect((await job("p-1")).note ?? null).toBeNull();
  });

  it("AC-7 \"+src/new.ts\" in both plans holds job B with the text for src/new.ts", async () => {
    const e = engine();
    await pair(e, ["+src/new.ts"], ["src/other.ts", "+src/new.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/new.ts");
  });

  it("AC-8 a job without a plan is never held and never holds another job", async () => {
    const e = engine(["a", "b"]);
    // A started job without a plan holds nobody.
    await makeJob(e, "a", 1, { state: "implementing", implement_runs: 1 });
    await makeJob(e, "a", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    // A new job without a plan is never held, even by a started job with a plan.
    await makeJob(e, "b", 1, { state: "implementing", implement_runs: 1 }, ["src/cli.ts"]);
    await makeJob(e, "b", 2, { state: "implementing", implement_runs: 0 });
    expect((await picked(e)).sort()).toEqual(["a-1", "a-2", "b-1", "b-2"]);
    expect((await job("a-2")).note ?? null).toBeNull();
    expect((await job("b-2")).note ?? null).toBeNull();
  });

  it("AC-8 an invalid stored plan counts as no plan", async () => {
    const e = engine();
    const a = await makeJob(e, "app", 1, { state: "implementing", implement_runs: 1 });
    mkdirSync(e.ctx.jobDir(a), { recursive: true });
    writeFileSync(join(e.ctx.jobDir(a), "plan.md"), "---\nsteps: nope\n---\n");
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect((await picked(e)).sort()).toEqual(["app-1", "app-2"]);
  });

  it("AC-13 a recipe with scheduling.shared_files gives the patterns, and a recipe without the key gives []", () => {
    const base = { contract: "codeplant/0.1", commands: { test: "pnpm test" } };
    const withKey = RecipeSchema.parse({ ...base, scheduling: { shared_files: ["src/store/*.ts", "src/flags.ts"] } });
    expect(withKey.scheduling.shared_files).toEqual(["src/store/*.ts", "src/flags.ts"]);
    expect(matchesAny("src/store/types.ts", withKey.scheduling.shared_files)).toBe(true);
    expect(matchesAny("src/cli.ts", withKey.scheduling.shared_files)).toBe(false);
    expect(RecipeSchema.parse(base).scheduling.shared_files).toEqual([]);
  });

  it("AC-16 parseConfig gives 120 without limits.max_overlap_wait_minutes and 30 with the value 30", () => {
    const project = (limits: Record<string, unknown>) => ({
      id: "app",
      repo: "acme/app",
      local_path: join(root, "app"),
      trigger_allowlist: ["alice"],
      approvers: ["alice"],
      limits,
    });
    const cfg = (limits: Record<string, unknown>) => parseConfig({ data_dir: join(root, "data"), projects: [project(limits)] });
    expect(cfg({}).projects[0]!.limits.max_overlap_wait_minutes).toBe(120);
    expect(cfg({ max_overlap_wait_minutes: 30 }).projects[0]!.limits.max_overlap_wait_minutes).toBe(30);
  });

  it("AC-9 of two first-Implement jobs with overlapping plans only the first in priority order starts and holds the other", async () => {
    const e = engine();
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 0 }, ["src/cli.ts", "src/a.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/cli.ts");
    expect((await job("app-1")).note ?? null).toBeNull();
  });

  it("AC-9 with factory_activity on, the second job gets queued reason file_overlap that names the first job", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    const b = await job("app-2");
    expect(b.queued_reason).toBe("file_overlap");
    expect((await held("app-2"))[0]!.data).toMatchObject({ reason: "file_overlap", holder: "app-1", files: ["src/cli.ts"] });
  });

  /** Two split parts of one parent plan: S1 covers AC-1, S2 covers AC-2. */
  async function parts(e: Engine, partOneFiles: string[], partTwoFiles: string[]) {
    const plan = [
      { files: partOneFiles, covers: ["AC-1"] },
      { files: partTwoFiles, covers: ["AC-2"] },
    ];
    const one = await makeJob(e, "app", 1, { state: "implementing", implement_runs: 1, ac_ids: ["AC-1"], parent_job_id: "app-9" });
    const two = await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0, ac_ids: ["AC-2"], parent_job_id: "app-9" });
    writeSteps(e, one, plan);
    writeSteps(e, two, plan);
  }

  it("AC-10 split part 2 is held by part 1 when their covered steps share a file", async () => {
    const e = engine();
    await parts(e, ["src/a.ts", "src/cli.ts"], ["src/cli.ts", "src/b.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/cli.ts");
  });

  it("AC-10 split part 2 is not held when their covered steps share no file", async () => {
    const e = engine();
    await parts(e, ["src/a.ts"], ["src/b.ts"]);
    expect((await picked(e)).sort()).toEqual(["app-1", "app-2"]);
    expect((await job("app-2")).note ?? null).toBeNull();
  });

  it("AC-11 an overlap only in a shared file does not hold job B", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 1 }, ["src/flags.ts", "src/a.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0, worktree: worktreeWithShared("b", ["src/flags.ts"]) }, ["src/flags.ts", "src/b.ts"]);
    expect((await picked(e)).sort()).toEqual(["app-1", "app-2"]);
    expect(await held("app-2")).toHaveLength(0);
  });

  it("AC-12 an overlap in src/flags.ts and src/cli.ts holds job B and the text names src/cli.ts", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 1 }, ["src/flags.ts", "src/cli.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0, worktree: worktreeWithShared("b", ["src/flags.ts"]) }, ["src/flags.ts", "src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/cli.ts");
    expect((await held("app-2"))[0]!.data).toMatchObject({ reason: "file_overlap", holder: "app-1", files: ["src/cli.ts"] });
  });

  it("AC-14 a job blocked by a usage limit and an overlap gets queued reason usage_limit", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    const until = new Date(Date.now() + 60 * 60_000).toISOString();
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 1, usage_limit_until: until }, ["src/cli.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect(await picked(e)).toEqual([]);
    expect((await job("app-2")).queued_reason).toBe("usage_limit");
  });

  it("AC-14 a job blocked by an overlap and a full review queue gets queued reason file_overlap", async () => {
    setFlag("factory_activity", true);
    const e = engine(["app"], { limits: { review_queue_cap: 1 } });
    // Both jobs start their first Implement run in this tick: job A fills the review queue and holds job B.
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    expect((await job("app-2")).queued_reason).toBe("file_overlap");
    expect((await held("app-2")).map((ev) => ev.data["reason"])).toEqual(["file_overlap"]);
  });

  it("AC-15 job C behind held job B starts, and job B stays before job C in priority order", async () => {
    const e = engine();
    // All three jobs start their first Implement run in the same tick.
    await makeJob(e, "app", 1, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    await makeJob(e, "app", 2, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    await makeJob(e, "app", 3, { state: "implementing", implement_runs: 0 }, ["src/other.ts"]);
    expect(await picked(e)).toEqual(["app-1", "app-3"]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/cli.ts");
    await store.updateJob("app-1", { state: "merged" });
    expect(await picked(e)).toEqual(["app-2", "app-3"]);
  });

  /** An engine whose clock is `offset` minutes ahead of the system clock. */
  function clockEngine(): { e: Engine; ahead: (minutes: number) => void } {
    let offset = 0;
    const e = engine(["app"], { limits: { max_overlap_wait_minutes: 30 }, now: () => new Date(Date.now() + offset * 60_000) });
    return { e, ahead: (minutes) => (offset = minutes) };
  }
  const overrides = async (id: string) => (await store.listEvents(id)).filter((ev) => ev.type === "overlap_override");

  it("AC-17 job B starts Implement after 30 minutes and its events contain one overlap_override event with the holder and the files", async () => {
    setFlag("factory_activity", true);
    const { e, ahead } = clockEngine();
    await pair(e, ["src/cli.ts", "src/a.ts"], ["src/a.ts", "src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    ahead(31);
    expect(await picked(e)).toEqual(["app-1", "app-2"]);
    const events = await overrides("app-2");
    expect(events).toHaveLength(1);
    expect(events[0]!.data).toEqual({ holder: "app-1", files: ["src/a.ts", "src/cli.ts"] });
    expect(await held("app-2")).toHaveLength(1);
  });

  it("AC-17 job B stays held before 30 minutes are over", async () => {
    setFlag("factory_activity", true);
    const { e, ahead } = clockEngine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
    await e.runnable();
    ahead(29);
    expect(await picked(e)).toEqual(["app-1"]);
    expect(await overrides("app-2")).toHaveLength(0);
    expect((await job("app-2")).queued_reason).toBe("file_overlap");
  });

  it("AC-17 with factory_activity off, job B starts after the maximum wait and gets one overlap_override event", async () => {
    const { e, ahead } = clockEngine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    expect(await picked(e)).toEqual(["app-1"]);
    ahead(31);
    expect(await picked(e)).toEqual(["app-1", "app-2"]);
    expect(await overrides("app-2")).toHaveLength(1);
    expect((await job("app-2")).note).toBeNull();
    expect(await held("app-2")).toHaveLength(0);
  });
});
