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

/** Hold a job whose plan changes the same files as a started job (ticket #47, flag `overlap_hold`). */
describe("overlap hold", () => {
  let store: JobStore;
  let root: string;

  beforeEach(() => {
    root = tempDir();
    store = new SqliteStore(":memory:");
  });

  function engine(projects: string[] = ["app"]) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      max_concurrent_jobs: 10,
      projects: projects.map((id) => ({
        id,
        repo: `acme/${id}`,
        local_path: join(root, id),
        trigger_allowlist: ["alice"],
        approvers: ["alice"],
      })),
    });
    const forge = new FakeForge("acme/app", join(root, "origin"));
    return new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}) });
  }

  /** Writes a valid stored plan whose steps change `files`. */
  function writePlan(e: Engine, job: Job, files: string[]) {
    const dir = e.ctx.jobDir(job);
    mkdirSync(dir, { recursive: true });
    const steps = files.map((f, i) => `  - id: S${i + 1}\n    description: change ${f}\n    files:\n      - "${f}"\n`).join("");
    const md = `---\ncontract: codeplant/0.1\napproach: change files\nsteps:\n${steps}size:\n  files: ${files.length}\n  est_lines: 10\n---\n\n# Plan\n`;
    writeFileSync(join(dir, "plan.md"), md);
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
    setFlag("overlap_hold", true);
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
    setFlag("overlap_hold", true);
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
    setFlag("overlap_hold", true);
    const e = engine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    const b = await job("app-2");
    expect(b.note).toBe("waits for app-1: both change src/cli.ts");
    expect(b.queued_reason ?? null).toBeNull();
    expect(await held("app-2")).toHaveLength(0);
  });

  for (const end of ["merged", "done", "abandoned", "declined"] as const) {
    it(`AC-4 job B starts in the tick after job A becomes ${end}`, async () => {
      setFlag("overlap_hold", true);
      const e = engine();
      await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
      expect(await picked(e)).toEqual(["app-1"]);
      await store.updateJob("app-1", { state: end });
      expect(await picked(e)).toEqual(["app-2"]);
      expect((await job("app-2")).note).toBeNull();
    });
  }

  it("AC-4 with factory_activity on, job B starts and its queued reason is cleared when job A merges", async () => {
    setFlag("overlap_hold", true);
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
    setFlag("overlap_hold", true);
    const e = engine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"], "escalated");
    expect(await picked(e)).toEqual([]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/cli.ts");
  });

  it("AC-6 a job in project Q does not hold a job in project P", async () => {
    setFlag("overlap_hold", true);
    const e = engine(["p", "q"]);
    await makeJob(e, "q", 1, { state: "implementing", implement_runs: 1 }, ["src/cli.ts"]);
    await makeJob(e, "p", 1, { state: "implementing", implement_runs: 0 }, ["src/cli.ts"]);
    expect((await picked(e)).sort()).toEqual(["p-1", "q-1"]);
    expect((await job("p-1")).note ?? null).toBeNull();
  });

  it("AC-7 \"+src/new.ts\" in both plans holds job B with the text for src/new.ts", async () => {
    setFlag("overlap_hold", true);
    const e = engine();
    await pair(e, ["+src/new.ts"], ["src/other.ts", "+src/new.ts"]);
    expect(await picked(e)).toEqual(["app-1"]);
    expect((await job("app-2")).note).toBe("waits for app-1: both change src/new.ts");
  });

  it("AC-8 a job without a plan is never held and never holds another job", async () => {
    setFlag("overlap_hold", true);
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
    setFlag("overlap_hold", true);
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

  it("with overlap_hold off, overlapping plans hold no job", async () => {
    setFlag("factory_activity", true);
    const e = engine();
    await pair(e, ["src/cli.ts"], ["src/cli.ts"]);
    expect((await picked(e)).sort()).toEqual(["app-1", "app-2"]);
    expect(await held("app-2")).toHaveLength(0);
  });
});
