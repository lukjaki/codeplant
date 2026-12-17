import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadSkill } from "../src/brief.js";
import { guardedConflicts } from "../src/checks.js";
import type { Plan } from "../src/contract/schemas.js";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { RecipeSchema } from "../src/recipe.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { git } from "../src/util/exec.js";
import { abortRebase, continueRebase, filesWithConflictMarkers, rebaseInProgress, stageFiles, startRebase, unmergedFiles } from "../src/workspace.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, type ScriptContext, tempDir, writeFiles } from "./helpers.js";

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

const SPEC = `---
contract: codeplant/0.1
ticket: "github:acme/app#1"
work_type: feature
intent: Provide a multiply helper.
decisions:
  - id: D1
    question: Number types
    answer: Accept any number.
acceptance_criteria:
  - id: AC-1
    given: two numbers
    when: the helper is called
    then: it returns their product
    verification: automated-test
---
`;

const ROUND = `---
contract: codeplant/0.1
round: 1
questions:
  - id: Q1
    title: Number types
    body: Should multiply accept floats?
    recommended: Accept any number.
---
`;

const plan = (extra: string[] = []) => `---
contract: codeplant/0.1
approach: Add multiply in its own module with a test.
steps:
  - id: S1
    description: Implement multiply and its test
    files: ${JSON.stringify(["+src/multiply.mjs", "+test/multiply.test.mjs", ...extra])}
    covers: [AC-1]
    tests: [test/multiply.test.mjs]
size: { files: 2, est_lines: 10 }
---
`;

const IMPLEMENT = JSON.stringify({
  contract: "codeplant/0.1",
  steps_done: ["S1"],
  tests: [{ ac: "AC-1", file: "test/multiply.test.mjs", name: "AC-1 multiplies two numbers" }],
  notes: "",
});
const MULTIPLY_TEST = 'import { multiply } from "../src/multiply.mjs";\n// AC-1 multiplies two numbers\nif (multiply(2, 3) !== 6) throw new Error("AC-1 failed");\n';

const resolveJson = (resolved: boolean, notes = "") => JSON.stringify({ contract: "codeplant/0.1", resolved, notes });

const isResolve = (ctx: ScriptContext) => ctx.brief.includes(".codeplant/out/resolve.json");

function read(ctx: ScriptContext, path: string): string {
  return readFileSync(join(ctx.workspace, path), "utf8");
}

describe("rebase conflict resolution in implement()", () => {
  let forge: FakeForge;
  let store: JobStore;
  let local: string;
  let root: string;

  beforeEach(async () => {
    root = tempDir();
    let origin: string;
    ({ origin, local } = await makeRepo(root, { ...SAMPLE_REPO, "db/schema.sql": "create table a;\n", "docs/other.md": "other\n" }));
    forge = new FakeForge("acme/app", origin);
    store = new SqliteStore(":memory:");
  });

  /** Brief texts of resolve runs, and repair_attempts seen by the implement runs after a rebase. */
  interface Harness {
    driver: ScriptedDriver;
    resolveBriefs: string[];
    implementRepairs: number[];
  }

  function harness(resolve: (ctx: ScriptContext) => void, planExtra: string[] = []): Harness {
    const h: Harness = { driver: undefined as unknown as ScriptedDriver, resolveBriefs: [], implementRepairs: [] };
    h.driver = new ScriptedDriver({
      grill: (ctx) => {
        if (ctx.brief.includes("reply (comment")) ctx.write(".codeplant/out/spec.md", SPEC);
        else ctx.write(".codeplant/out/round.md", ROUND);
      },
      plan: (ctx) => ctx.write(".codeplant/out/plan.md", plan(planExtra)),
      implement: async (ctx) => {
        if (isResolve(ctx)) {
          h.resolveBriefs.push(ctx.brief);
          return resolve(ctx);
        }
        h.implementRepairs.push((await store.getJob("app-1"))!.repair_attempts);
        ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return a * b;\n}\n");
        ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
        ctx.write(".codeplant/out/implement.json", IMPLEMENT);
      },
      review: (ctx) => {
        const lens = /Your lens: \*\*(\w+)\*\*/.exec(ctx.brief)![1];
        ctx.write(".codeplant/out/review-findings.json", JSON.stringify({ contract: "codeplant/0.1", lens, findings: [] }));
      },
    });
    return h;
  }

  function engine(driver: ScriptedDriver, limits: Record<string, number> = {}) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [
        {
          id: "app",
          forge: "github",
          repo: "acme/app",
          local_path: local,
          trigger_allowlist: ["alice"],
          approvers: ["alice"],
          holdout: { enabled: false },
          review: { lenses: ["spec"] },
          limits: { station_retries: 1, repair_retries: 3, ...limits },
        },
      ],
    });
    return new Engine({ config, store, forge: () => forge, driver: () => driver });
  }

  const job = async () => (await store.getJob("app-1"))!;
  const escalations = async () => (await store.listEvents("app-1")).filter((e) => e.type === "escalated");

  /** Take ticket 1 to in_review, commit `jobEdits` on the job branch, push `baseEdits` to main, then ask for a fix. */
  async function conflict(e: Engine, jobEdits: Record<string, string>[], baseEdits: { message: string; files: Record<string, string> }[]) {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    await e.runUntilIdle();
    forge.comment(1, "alice", "Q1 yes");
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();
    if ((await job()).state === "awaiting_plan_approval") {
      forge.comment(1, "alice", "/approve-plan");
      await e.runUntilIdle();
    }
    expect((await job()).state).toBe("in_review");
    const ws = (await job()).worktree!;
    for (const [i, files] of jobEdits.entries()) {
      writeFiles(ws, files);
      await git(ws, "add", "-A");
      await git(ws, ...ID, "commit", "--quiet", "-m", `job edit ${i + 1}`);
    }
    for (const b of baseEdits) {
      writeFiles(local, b.files);
      await git(local, "add", "-A");
      await git(local, ...ID, "commit", "--quiet", "-m", b.message);
    }
    await git(local, "push", "--quiet", "origin", "HEAD:main");
    forge.crComment(forge.changeRequests[0]!.number, "alice", "/fix please update");
    await e.runUntilIdle();
  }

  const README_CONFLICT = {
    job: { "README.md": "# sample\njob line\n" },
    base: { message: "base: readme line", files: { "README.md": "# sample\nbase line\n" } },
  };
  const README_BOTH = "# sample\nbase line\njob line\n";

  it("AC-1 an agent resolves one conflict and the job moves on to Verify", async () => {
    const h = harness((ctx) => {
      ctx.write("README.md", README_BOTH);
      ctx.write(".codeplant/out/resolve.json", resolveJson(true, "kept both lines"));
    });
    await conflict(engine(h.driver), [README_CONFLICT.job], [README_CONFLICT.base]);
    expect(h.resolveBriefs).toHaveLength(1);
    const j = await job();
    expect(j.state).toBe("in_review");
    expect(await escalations()).toEqual([]);
    const transitions = (await store.listEvents("app-1")).filter((e) => e.type === "state").map((e) => e.data.to);
    expect(transitions.filter((t) => t === "verifying").length).toBe(2);
    const readme = readFileSync(join(j.worktree!, "README.md"), "utf8");
    expect(readme).toBe(README_BOTH);
    expect(readme).not.toMatch(/^(<<<<<<<|>>>>>>>)/m);
    expect(await rebaseInProgress(j.worktree!)).toBe(false);
  });

  it("AC-2 two conflicting job commits get one agent run each, stay separate, and use one repair attempt", async () => {
    const h = harness((ctx) => {
      if (read(ctx, "README.md").includes("<<<<<<<")) ctx.write("README.md", README_BOTH);
      if (read(ctx, "src/math.mjs").includes("<<<<<<<")) ctx.write("src/math.mjs", "export function add(a, b) {\n  return b + a; // base\n}\n");
      ctx.write(".codeplant/out/resolve.json", resolveJson(true));
    });
    await conflict(
      engine(h.driver),
      [README_CONFLICT.job, { "src/math.mjs": "export function add(a, b) {\n  return b + a;\n}\n" }],
      [{ message: "base: readme and math", files: { "README.md": "# sample\nbase line\n", "src/math.mjs": "export function add(a, b) {\n  return a + b; // base\n}\n" } }],
    );
    expect(h.resolveBriefs).toHaveLength(2);
    expect(h.implementRepairs).toEqual([0, 1]);
    const j = await job();
    expect(j.state).toBe("in_review");
    const log = (await git(j.worktree!, "log", "--format=%s", `${j.base_sha}..HEAD`)).split("\n");
    expect(log).toContain("job edit 1");
    expect(log).toContain("job edit 2");
  });

  it("AC-13 a clean rebase runs no resolve agent and keeps repair_attempts", async () => {
    const h = harness(() => {
      throw new Error("no resolve run expected");
    });
    await conflict(engine(h.driver), [README_CONFLICT.job], [{ message: "base: other docs", files: { "docs/other.md": "changed\n" } }]);
    expect(h.resolveBriefs).toEqual([]);
    expect(h.implementRepairs).toEqual([0, 0]);
    expect((await job()).state).toBe("in_review");
    expect((await store.listEvents("app-1")).some((e) => e.type === "rebase_conflict")).toBe(false);
  });

  it("AC-9 a job with an exhausted repair budget escalates without an agent run", async () => {
    const h = harness(() => {
      throw new Error("no resolve run expected");
    });
    await conflict(engine(h.driver, { repair_retries: 0 }), [README_CONFLICT.job], [README_CONFLICT.base]);
    expect(h.resolveBriefs).toEqual([]);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(await rebaseInProgress(j.worktree!)).toBe(false);
    expect((await escalations()).at(-1)!.data.details).toContain("Conflicting files: README.md");
  });

  it("AC-3 a conflict in a protected path the plan does not list escalates without an agent run", async () => {
    const h = harness(() => {
      throw new Error("no resolve run expected");
    });
    await conflict(
      engine(h.driver),
      [{ "db/schema.sql": "create table job;\n" }],
      [{ message: "base: schema", files: { "db/schema.sql": "create table base;\n" } }],
    );
    expect(h.resolveBriefs).toEqual([]);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(await rebaseInProgress(j.worktree!)).toBe(false);
    expect(JSON.stringify((await escalations()).at(-1)!.data.details)).toContain("db/schema.sql");
  });

  it("a conflict in a protected path the plan lists is resolved by the agent, as Implement may change it", async () => {
    const h = harness((ctx) => {
      ctx.write("db/schema.sql", "create table base;\ncreate table job;\n");
      ctx.write(".codeplant/out/resolve.json", resolveJson(true, "kept both tables"));
    }, ["db/schema.sql"]);
    await conflict(
      engine(h.driver),
      [{ "db/schema.sql": "create table job;\n" }],
      [{ message: "base: schema", files: { "db/schema.sql": "create table base;\n" } }],
    );
    expect(h.resolveBriefs).toHaveLength(1);
    const j = await job();
    expect(j.state).toBe("in_review");
    expect(readFileSync(join(j.worktree!, "db/schema.sql"), "utf8")).toBe("create table base;\ncreate table job;\n");
  });

  for (const path of [".codeplant/knowledge/notes.md", ".github/workflows/ci.yml"]) {
    it(`AC-4 a conflict under .codeplant/ or in CI config escalates without an agent run (${path})`, async () => {
      const h = harness(() => {
        throw new Error("no resolve run expected");
      });
      await conflict(engine(h.driver), [{ [path]: "job\n" }], [{ message: "base: guarded file", files: { [path]: "base\n" } }]);
      expect(h.resolveBriefs).toEqual([]);
      const j = await job();
      expect(j.state).toBe("escalated");
      expect(await rebaseInProgress(j.worktree!)).toBe(false);
      expect(JSON.stringify((await escalations()).at(-1)!.data.details)).toContain(path);
    });
  }

  it("AC-5 resolved false aborts the rebase and escalates with the notes and files", async () => {
    const h = harness((ctx) => ctx.write(".codeplant/out/resolve.json", resolveJson(false, "the two lines contradict each other")));
    await conflict(engine(h.driver), [README_CONFLICT.job], [README_CONFLICT.base]);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.escalation_reason).toContain("rebases cleanly");
    expect(await rebaseInProgress(j.worktree!)).toBe(false);
    const details = JSON.stringify((await escalations()).at(-1)!.data.details);
    expect(details).toContain("the two lines contradict each other");
    expect(details).toContain("README.md");
  });

  for (const [label, content] of [
    ["missing", null],
    ["invalid", JSON.stringify({ contract: "codeplant/0.1", resolved: "yes" })],
  ] as const) {
    it(`AC-6 a missing or invalid resolve.json escalates with no second agent run (${label})`, async () => {
      const h = harness((ctx) => {
        ctx.write("README.md", README_BOTH);
        if (content) ctx.write(".codeplant/out/resolve.json", content);
      });
      await conflict(engine(h.driver), [README_CONFLICT.job], [README_CONFLICT.base]);
      expect(h.resolveBriefs).toHaveLength(1);
      const j = await job();
      expect(j.state).toBe("escalated");
      expect(await rebaseInProgress(j.worktree!)).toBe(false);
      expect(JSON.stringify((await escalations()).at(-1)!.data.details)).toContain("README.md");
    });
  }

  it("AC-7 a left conflict marker escalates and names the file", async () => {
    const h = harness((ctx) => ctx.write(".codeplant/out/resolve.json", resolveJson(true)));
    await conflict(engine(h.driver), [README_CONFLICT.job], [README_CONFLICT.base]);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(await rebaseInProgress(j.worktree!)).toBe(false);
    expect((await escalations()).at(-1)!.data.details).toContain("Conflict markers remain in: README.md");
  });

  it("AC-8 a change outside the conflict list escalates and names that file", async () => {
    const h = harness((ctx) => {
      ctx.write("README.md", README_BOTH);
      ctx.write("src/math.mjs", "// sneaky\n");
      ctx.write(".codeplant/out/resolve.json", resolveJson(true));
    });
    await conflict(engine(h.driver), [README_CONFLICT.job], [README_CONFLICT.base]);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(await rebaseInProgress(j.worktree!)).toBe(false);
    expect((await escalations()).at(-1)!.data.details).toContain("The agent changed files outside the conflict list: src/math.mjs");
  });

  it("AC-10 /retry with a hint reruns the agent resolution and the resolve brief contains the hint", async () => {
    const h = harness((ctx) => {
      if (!ctx.brief.includes("put the base line first")) return ctx.write(".codeplant/out/resolve.json", resolveJson(false, "unsure"));
      ctx.write("README.md", README_BOTH);
      ctx.write(".codeplant/out/resolve.json", resolveJson(true));
    });
    const e = engine(h.driver);
    await conflict(e, [README_CONFLICT.job], [README_CONFLICT.base]);
    expect((await job()).state).toBe("escalated");
    forge.comment(1, "alice", "/retry put the base line first");
    await e.runUntilIdle();
    expect(h.resolveBriefs).toHaveLength(2);
    expect(h.resolveBriefs[1]).toContain("Approver hint: put the base line first");
    expect((await job()).state).toBe("in_review");
  });

  it("AC-11 the brief lists conflicting files, the replayed commit message and diff, only base commits that touch those files, and the spec", async () => {
    let specInput = "";
    const h = harness((ctx) => {
      specInput = read(ctx, ".codeplant/in/spec.md");
      ctx.write(".codeplant/out/resolve.json", resolveJson(false, "stop here"));
    });
    await conflict(
      engine(h.driver),
      [README_CONFLICT.job],
      [README_CONFLICT.base, { message: "base: unrelated docs", files: { "docs/other.md": "changed\n" } }],
    );
    const brief = h.resolveBriefs[0]!;
    expect(brief).toContain("Conflicting files: README.md.");
    expect(brief).toContain("job edit 1");
    expect(brief).toContain("+job line");
    expect(brief).toContain("base: readme line");
    expect(brief).not.toContain("base: unrelated docs");
    expect(brief).toContain(".codeplant/in/spec.md");
    expect(specInput).toBe(SPEC);
    expect(brief).toContain(loadSkill("resolve"));
  });
});

describe("rebase helpers", () => {
  const project = { remote: "origin", base_branch: "main" } as Parameters<typeof startRebase>[1];

  async function setup(baseFile: string, baseContent: string) {
    const root = tempDir();
    const { local } = await makeRepo(root, { "a.txt": "a\n", "b.txt": "b\n" });
    await git(local, "checkout", "--quiet", "-b", "job");
    writeFiles(local, { "a.txt": "job\n" });
    await git(local, ...ID, "commit", "--quiet", "-am", "job change");
    await git(local, "checkout", "--quiet", "main");
    writeFiles(local, { [baseFile]: baseContent });
    await git(local, ...ID, "commit", "--quiet", "-am", "base change");
    await git(local, "push", "--quiet", "origin", "main");
    await git(local, "checkout", "--quiet", "job");
    return local;
  }

  it("AC-13 rebases cleanly when nothing conflicts", async () => {
    const ws = await setup("b.txt", "base\n");
    expect(await startRebase(ws, project)).toEqual({ done: true });
    expect(await rebaseInProgress(ws)).toBe(false);
    expect(readFileSync(join(ws, "b.txt"), "utf8")).toBe("base\n");
  });

  it("stops with unmerged files, continues after a resolution, and can abort", async () => {
    const ws = await setup("a.txt", "base\n");
    const step = await startRebase(ws, project);
    expect(step.done).toBe(false);
    expect(await rebaseInProgress(ws)).toBe(true);
    expect(await unmergedFiles(ws)).toEqual(["a.txt"]);
    expect(filesWithConflictMarkers(ws, ["a.txt", "missing.txt"])).toEqual(["a.txt"]);
    await abortRebase(ws);
    expect(await rebaseInProgress(ws)).toBe(false);
    expect(existsSync(join(ws, "a.txt"))).toBe(true);

    await startRebase(ws, project);
    writeFiles(ws, { "a.txt": "base\njob\n" });
    expect(filesWithConflictMarkers(ws, ["a.txt"])).toEqual([]);
    await stageFiles(ws, ["a.txt"]);
    expect(await unmergedFiles(ws)).toEqual([]);
    expect(await continueRebase(ws)).toEqual({ done: true });
    expect(await rebaseInProgress(ws)).toBe(false);
    expect(await git(ws, "log", "-1", "--format=%s")).toBe("job change");
  });

  it("AC-3 AC-4 guardedConflicts flags protected_paths, .codeplant/ and CI config files", () => {
    const recipe = RecipeSchema.parse({
      contract: "codeplant/0.1",
      commands: { install: false, build: false, typecheck: false, lint: false, format_check: false, test: "t", test_select: "t {tag}", coverage: false },
      protected_paths: ["db/**"],
    });
    expect(guardedConflicts(["db/x.sql", ".codeplant/recipe.yml", ".github/workflows/ci.yml", "Jenkinsfile", "src/a.ts"], recipe)).toEqual([
      "db/x.sql",
      ".codeplant/recipe.yml",
      ".github/workflows/ci.yml",
      "Jenkinsfile",
    ]);
    // A protected file the plan lists is the job's own work; .codeplant/ and CI config stay guarded.
    const listed = { steps: [{ files: ["db/x.sql", ".github/workflows/ci.yml"] }] } as unknown as Plan;
    expect(guardedConflicts(["db/x.sql", "db/y.sql", ".github/workflows/ci.yml"], recipe, listed)).toEqual(["db/y.sql", ".github/workflows/ci.yml"]);
  });
});
