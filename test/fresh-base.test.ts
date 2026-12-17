import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, type ScriptContext, tempDir, writeFiles } from "./helpers.js";

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

const ROUND = `---
contract: codeplant/0.1
round: 1
self_answered: []
questions:
  - id: Q1
    title: Number types
    body: Should multiply accept floats?
    recommended: Accept any number.
---
`;

const spec = (ticket: number) => `---
contract: codeplant/0.1
ticket: "github:acme/app#${ticket}"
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

const PLAN = `---
contract: codeplant/0.1
approach: Add multiply in its own module with a test.
steps:
  - id: S1
    description: Implement multiply and its test
    files: ["+src/multiply.mjs", "+test/multiply.test.mjs"]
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
const HOLDOUT_TEST = 'import { multiply } from "../../src/multiply.mjs";\n// AC-1 holdout\nif (multiply(-2, 3) !== -6) throw new Error("AC-1 holdout failed");\n';

function writeGood(ctx: ScriptContext) {
  ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return a * b;\n}\n");
  ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
  ctx.write(".codeplant/out/implement.json", IMPLEMENT);
}

function writeHoldout(ctx: ScriptContext) {
  ctx.write(".codeplant/out/holdout/test/holdout/multiply.test.mjs", HOLDOUT_TEST);
  ctx.write(".codeplant/out/holdout.json", JSON.stringify({ contract: "codeplant/0.1", tests: [{ ac: "AC-1", file: "test/holdout/multiply.test.mjs", name: "AC-1 holdout" }] }));
}

const noFindings = (ctx: ScriptContext) => {
  const lens = /Your lens: \*\*(\w+)\*\*/.exec(ctx.brief)![1];
  ctx.write(".codeplant/out/review-findings.json", JSON.stringify({ contract: "codeplant/0.1", lens, findings: [] }));
};

/** The fresh base before the first Implement run (ticket #47, flag `overlap_hold`). */
describe("fresh base before the first Implement run", () => {
  let forge: FakeForge;
  let store: JobStore;
  let origin: string;
  let local: string;
  let root: string;

  beforeEach(async () => {
    root = tempDir();
    ({ origin, local } = await makeRepo(root, SAMPLE_REPO));
    forge = new FakeForge("acme/app", origin);
    store = new SqliteStore(":memory:");
  });

  function script(overrides: ConstructorParameters<typeof ScriptedDriver>[0] = {}) {
    return new ScriptedDriver({
      grill: (ctx) => {
        if (ctx.brief.includes("reply (comment")) ctx.write(".codeplant/out/spec.md", spec(Number(/acme\/app#(\d+)/.exec(ctx.brief)![1])));
        else ctx.write(".codeplant/out/round.md", ROUND);
      },
      plan: (ctx) => ctx.write(".codeplant/out/plan.md", PLAN),
      holdout: writeHoldout,
      implement: writeGood,
      review: noFindings,
      ...overrides,
    });
  }

  function engine(driver: ScriptedDriver, project: Record<string, unknown> = {}) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      max_concurrent_jobs: 10,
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
          limits: { station_retries: 1, repair_retries: 3 },
          ...project,
        },
      ],
    });
    return new Engine({ config, store, forge: () => forge, driver: () => driver });
  }

  const job = async (id = "app-1") => (await store.getJob(id))!;

  /** Takes each ticket through Grill and Plan, and stops when every job waits for its first Implement run. */
  async function toImplement(e: Engine, tickets: number[]) {
    await e.runUntilIdle();
    for (const t of tickets) forge.comment(t, "alice", "Q1 yes");
    await e.runUntilIdle();
    for (const t of tickets) forge.comment(t, "alice", "/approve-spec");
    for (let i = 0; i < 20; i++) {
      const jobs = await Promise.all(tickets.map((t) => job(`app-${t}`)));
      if (jobs.every((j) => j.state === "implementing" && j.implement_runs === 0)) return;
      await e.tick();
    }
    throw new Error("the jobs did not reach Implement");
  }

  /** Pushes a commit to the base branch from another clone. Returns the new base head. */
  async function pushBase(path: string, content: string): Promise<string> {
    const other = join(root, `other-${Math.random().toString(36).slice(2)}`);
    await git(root, "clone", "--quiet", origin, other);
    writeFiles(other, { [path]: content });
    await git(other, "add", "-A");
    await git(other, ...ID, "commit", "--quiet", "-m", `base change to ${path}`);
    await git(other, "push", "--quiet", "origin", "HEAD:main");
    return git(other, "rev-parse", "HEAD");
  }

  it("AC-18 with the flag on, the holdout tests and the first Implement run use the current base head, and base_sha is that head", async () => {
    setFlag("overlap_hold", true);
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    let holdoutHead = "";
    let implementHead = "";
    const driver = script({
      holdout: async (ctx) => {
        holdoutHead = await git(ctx.workspace, "rev-parse", "HEAD");
        writeHoldout(ctx);
      },
      implement: async (ctx) => {
        if (ctx.run === 1) implementHead = await git(ctx.workspace, "rev-parse", "HEAD");
        writeGood(ctx);
      },
    });
    const e = engine(driver, { holdout: { enabled: true } });
    await toImplement(e, [1]);
    const oldBase = (await job()).base_sha!;
    const head = await pushBase("docs/later.md", "a later base commit\n");
    expect(head).not.toBe(oldBase);

    await e.runUntilIdle();
    expect(holdoutHead).toBe(head);
    expect(implementHead).toBe(head);
    const after = await job();
    expect(after.base_sha).toBe(head);
    expect((await store.listEvents("app-1")).filter((ev) => ev.type === "verify").map((ev) => ev.data.result)).toContain("pass");
    expect(forge.changeRequests[0]!.body).toContain("| holdout.AC-1 | pass |");
  });

  it("AC-18 with the flag on and no holdout tests, the first Implement run uses the current base head", async () => {
    setFlag("overlap_hold", true);
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    let implementHead = "";
    const driver = script({
      implement: async (ctx) => {
        if (ctx.run === 1) implementHead = await git(ctx.workspace, "rev-parse", "HEAD");
        writeGood(ctx);
      },
    });
    const e = engine(driver);
    await toImplement(e, [1]);
    const head = await pushBase("docs/later.md", "a later base commit\n");

    await e.runUntilIdle();
    expect(implementHead).toBe(head);
    expect((await job()).base_sha).toBe(head);
    expect(driver.calls).not.toContain("holdout");
  });

  it("AC-19 with the flag on, a rebase conflict before the first Implement run escalates the job and Implement does not run", async () => {
    setFlag("overlap_hold", true);
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const briefs: string[] = [];
    const driver = script({
      implement: (ctx) => {
        briefs.push(ctx.brief);
        if (ctx.brief.includes("You resolve a rebase conflict")) {
          ctx.write(".codeplant/out/resolve.json", JSON.stringify({ contract: "codeplant/0.1", resolved: false, notes: "both change the title" }));
        } else writeGood(ctx);
      },
    });
    const e = engine(driver, { holdout: { enabled: true } });
    await toImplement(e, [1]);
    const before = await job();
    const worktree = before.worktree!;
    writeFiles(worktree, { "README.md": "# job title\n" });
    await git(worktree, "add", "README.md");
    await git(worktree, ...ID, "commit", "--quiet", "-m", "job change");
    const branchHead = await git(worktree, "rev-parse", "HEAD");
    await pushBase("README.md", "# base title\n");

    await e.runUntilIdle();
    const after = await job();
    expect(after.state).toBe("escalated");
    expect(after.escalation_reason).toContain("no longer rebases cleanly");
    expect(after.implement_runs).toBe(0);
    expect(driver.calls).not.toContain("holdout");
    expect(briefs.every((b) => b.includes("You resolve a rebase conflict"))).toBe(true);
    expect(await git(worktree, "rev-parse", "HEAD")).toBe(branchHead);
    expect(after.base_sha).toBe(before.base_sha);
  });

  it("AC-20 with the flag off, overlapping plans hold no job, write no overlap event, and the branch and base_sha stay on the old base", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    forge.addTicket(2, "Add multiply too", "Also multiply.", "alice");
    const implementHeads = new Map<string, string>();
    const driver = script({
      implement: async (ctx) => {
        const id = /Job: (\S+)/.exec(ctx.brief)![1]!;
        if (!implementHeads.has(id)) implementHeads.set(id, await git(ctx.workspace, "rev-parse", "HEAD"));
        writeGood(ctx);
      },
    });
    const e = engine(driver);
    await toImplement(e, [1, 2]);
    const oldBases = new Map([
      ["app-1", (await job("app-1")).base_sha!],
      ["app-2", (await job("app-2")).base_sha!],
    ]);
    await pushBase("docs/later.md", "a later base commit\n");

    expect((await e.runnable()).map((j) => j.id).sort()).toEqual(["app-1", "app-2"]);
    await e.tick();
    for (const id of ["app-1", "app-2"]) {
      const j = await job(id);
      expect(j.queued_reason).not.toBe("file_overlap");
      expect(j.implement_runs).toBe(1);
      expect(j.base_sha).toBe(oldBases.get(id));
      expect(implementHeads.get(id)).toBe(oldBases.get(id));
      const types = (await store.listEvents(id)).map((ev) => ev.type);
      expect(types).not.toContain("held");
      expect(types).not.toContain("overlap_override");
    }
  });
});
