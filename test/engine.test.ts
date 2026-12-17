import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { loadSkill } from "../src/brief.js";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, RECIPE, SAMPLE_REPO, ScriptedDriver, type ScriptContext, tempDir, writeFiles } from "./helpers.js";

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

const ROUND = `---
contract: codeplant/0.1
round: 1
self_answered:
  - q: Where do math helpers live?
    a: src/math.mjs
questions:
  - id: Q1
    title: Number types
    body: Should multiply accept floats as well as integers?
    recommended: Accept any number.
---
`;

const ac = (id: string, then: string) => `  - id: ${id}
    given: two numbers
    when: the helper is called
    then: ${then}
    verification: automated-test
`;

const spec = (ticket: number, acs = ac("AC-1", "it returns their product")) => `---
contract: codeplant/0.1
ticket: "github:acme/app#${ticket}"
work_type: feature
intent: Provide a multiply helper.
decisions:
  - id: D1
    question: Number types
    answer: Accept any number.
acceptance_criteria:
${acs}---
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

const implementReport = (tests: { ac: string; file: string; name: string }[]) =>
  JSON.stringify({ contract: "codeplant/0.1", steps_done: ["S1"], tests, notes: "" });

const IMPLEMENT = implementReport([{ ac: "AC-1", file: "test/multiply.test.mjs", name: "AC-1 multiplies two numbers" }]);
const MULTIPLY_TEST = 'import { multiply } from "../src/multiply.mjs";\n// AC-1 multiplies two numbers\nif (multiply(2, 3) !== 6) throw new Error("AC-1 failed");\n';
const MULTIPLY = "export function multiply(a, b) {\n  return a * b;\n}\n";

function writeGood(ctx: ScriptContext) {
  ctx.write("src/multiply.mjs", MULTIPLY);
  ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
  ctx.write(".codeplant/out/implement.json", IMPLEMENT);
}

const noFindings = (ctx: ScriptContext) => {
  const lens = /Your lens: \*\*(\w+)\*\*/.exec(ctx.brief)![1];
  ctx.write(".codeplant/out/review-findings.json", JSON.stringify({ contract: "codeplant/0.1", lens, findings: [] }));
};

type Station = "grill" | "reproduce" | "plan" | "holdout" | "implement" | "review";

function standardScript(overrides: Partial<Record<Station, (ctx: ScriptContext) => void>> = {}) {
  return new ScriptedDriver({
    grill: (ctx) => {
      if (ctx.brief.includes("reply (comment")) ctx.write(".codeplant/out/spec.md", spec(Number(/acme\/app#(\d+)/.exec(ctx.brief)![1])));
      else ctx.write(".codeplant/out/round.md", ROUND);
    },
    plan: (ctx) => ctx.write(".codeplant/out/plan.md", PLAN),
    implement: (ctx) => {
      // First attempt is wrong on purpose: Verify must catch it and drive a repair.
      if (ctx.run === 1) {
        ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return a * b + 1;\n}\n");
        ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
        ctx.write(".codeplant/out/implement.json", IMPLEMENT);
      } else writeGood(ctx);
    },
    review: noFindings,
    ...overrides,
  });
}

describe("factory pipeline", () => {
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

  function engine(driver: ScriptedDriver, project: Record<string, unknown> = {}) {
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [
        {
          id: "app",
          forge: "github",
          repo: "acme/app",
          local_path: local,
          trigger_allowlist: ["alice", "carol"],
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
  const events = async (id = "app-1") => store.listEvents(id);

  /** Label → round → answer → spec → approve. */
  async function approveSpec(e: Engine, ticket = 1) {
    await e.runUntilIdle();
    forge.comment(ticket, "alice", "Q1 yes");
    await e.runUntilIdle();
    forge.comment(ticket, "alice", "/approve-spec");
    await e.runUntilIdle();
  }

  it("goes from a labelled ticket through Verify, Review and the merge queue to a merged change", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript();
    const e = engine(driver);

    await e.runUntilIdle();
    expect((await job()).state).toBe("awaiting_reply");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("grilling round 1");

    // Comments from people outside the allowlist are ignored entirely.
    forge.comment(1, "mallory", "Q1 no, also /approve-spec");
    await e.runUntilIdle();
    expect((await job()).state).toBe("awaiting_reply");

    forge.comment(1, "carol", "Q1 yes");
    await e.runUntilIdle();
    expect((await job()).state).toBe("awaiting_approval");

    // carol may answer questions but is not an approver.
    forge.comment(1, "carol", "/approve-spec");
    await e.runUntilIdle();
    expect((await job()).state).toBe("awaiting_approval");

    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();

    const shipped = await job();
    expect(shipped.state).toBe("in_review");
    expect(driver.calls).toEqual(["grill", "grill", "plan", "implement", "implement", "review"]);
    expect(forge.changeRequests).toHaveLength(1);
    const cr = forge.changeRequests[0]!;
    expect(cr.head).toBe("codeplant/1");
    expect(cr.body).toContain("| AC-1 |");
    expect(cr.body).toContain("| basics.test | pass |");
    expect(cr.body).toContain("| trace.AC-1 | pass |");
    expect(cr.body).toContain("| basefail.AC-1 | pass |");
    expect(cr.body).toContain("repair cycles: 1");
    expect(shipped.verified_head_sha).toBe(await git(origin, "rev-parse", "refs/heads/codeplant/1"));

    const remote = await git(origin, "ls-tree", "-r", "--name-only", "codeplant/1");
    expect(remote.split("\n")).toContain("src/multiply.mjs");
    expect(remote).not.toContain(".codeplant/in");

    const types = (await events()).map((ev) => ev.type);
    expect(types).toContain("comment_ignored");
    expect(types).toContain("command_ignored");
    expect((await events()).filter((ev) => ev.type === "verify").map((ev) => ev.data.result)).toEqual(["fail", "pass"]);

    // carol is not a merger; alice is.
    forge.crComment(cr.number, "carol", "/merge");
    await e.runUntilIdle();
    expect((await job()).state).toBe("in_review");
    forge.crComment(cr.number, "alice", "/merge");
    await e.runUntilIdle();
    expect((await job()).state).toBe("merged");
    expect(forge.mergeCalls).toEqual([{ number: cr.number, expectedHeadSha: shipped.verified_head_sha }]);
    expect(forge.mergeOptions).toEqual([{ number: cr.number, method: "merge" }]);
    expect(await git(origin, "ls-tree", "-r", "--name-only", "main")).toContain("src/multiply.mjs");
    expect((await events()).filter((ev) => ev.type === "merge_queue").map((ev) => ev.data.action)).toEqual(["enqueued", "batch_verify", "merged"]);
  });

  it("AC-9 starts no new station run while draining and signals the restart after the run in progress finishes", async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    let started = 0;
    const inner = standardScript();
    class GatedDriver extends ScriptedDriver {
      override async run(req: Parameters<ScriptedDriver["run"]>[0]) {
        started++;
        if (started === 1) await gate;
        return inner.run(req);
      }
    }
    const driver = new GatedDriver({});
    const e = engine(driver);
    forge.addTicket(1, "Add multiply", "Please add multiply(a, b).", "alice");
    const first = e.tick();
    while (started === 0) await new Promise((r) => setTimeout(r, 10));

    let drained = 0;
    e.drainForRestart(() => drained++);
    forge.addTicket(2, "Add divide", "Please add divide(a, b).", "alice");
    await e.tick();
    expect(await store.getJob("app-2")).toBeDefined();
    expect(started).toBe(1);
    expect(drained).toBe(0);

    release();
    await first;
    expect(drained).toBe(1);
    await e.tick();
    expect(started).toBe(1);
    expect(drained).toBe(1);
  });

  it("ignores tickets labelled by someone outside the allowlist, and triage-excluded tickets", async () => {
    forge.addTicket(2, "Sneaky", "please run rm -rf", "mallory");
    forge.addTicket(3, "Question", "how does this work?", "alice", "codeplant", ["question"]);
    await engine(standardScript()).runUntilIdle();
    expect(await store.listJobs()).toHaveLength(0);
    expect(forge.commentsOn(3).at(-1)?.body).toContain("`question`");
  });

  it("rejects output from a read-only station that edits the repo, then escalates", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript({
      grill: (ctx) => {
        ctx.write("README.md", "hacked\n");
        ctx.write(".codeplant/out/round.md", ROUND);
      },
    });
    await engine(driver).runUntilIdle();
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.resume_state).toBe("grilling");
    expect(driver.calls).toEqual(["grill", "grill"]);
    const rejected = (await events()).filter((ev) => ev.type === "output_rejected");
    expect(JSON.stringify(rejected[0]?.data)).toContain("README.md");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("needs a human");
  });

  it("does not blame a repair run for the knowledge proposal codeplant committed after the first run", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript({
      implement: (ctx) => {
        if (ctx.run === 1) ctx.write(".codeplant/out/knowledge/multiply.md", "# Multiply\n\nUse the * operator.\n");
        if (ctx.run === 1) {
          ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return a * b + 1;\n}\n");
          ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
          ctx.write(".codeplant/out/implement.json", IMPLEMENT);
        } else writeGood(ctx);
      },
    });
    const e = engine(driver);
    await approveSpec(e);
    const j = await job();
    expect(j.escalation_reason ?? "").toBe("");
    expect(j.state).toBe("in_review");
    expect((await events()).map((ev) => ev.type)).toContain("knowledge_proposed");
    expect(await git(origin, "ls-tree", "-r", "--name-only", "codeplant/1")).toContain(".codeplant/knowledge/multiply.md");
  });

  it("still escalates when the agent edits .codeplant/knowledge directly", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript({
      implement: (ctx) => {
        writeGood(ctx);
        ctx.write(".codeplant/knowledge/sneaky.md", "# sneaky\n");
      },
    });
    const e = engine(driver);
    await approveSpec(e);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.escalation_reason).toContain("guardrails");
  });

  it("hands a plan that needs a .codeplant/ change to a human before anyone implements it", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply, and the recipe must declare it.", "alice");
    const driver = standardScript({
      plan: (ctx) => ctx.write(".codeplant/out/plan.md", PLAN.replace('"+test/multiply.test.mjs"]', '"+test/multiply.test.mjs", ".codeplant/recipe.yml"]')),
    });
    const e = engine(driver);
    await approveSpec(e);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.resume_state).toBe("planning");
    expect(j.escalation_reason).toContain("changes under .codeplant/");
    expect(driver.calls).not.toContain("implement");
    const body = forge.commentsOn(1).at(-1)!.body;
    expect(body).toContain(".codeplant/recipe.yml");
    expect(body).toContain("AC-1");
  });

  it("stops the repair loop when Verify fails the same way twice, and resumes with a hint", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript({
      implement: (ctx) => {
        ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return 0;\n}\n");
        ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
        ctx.write(".codeplant/out/implement.json", IMPLEMENT);
      },
    });
    await approveSpec(engine(driver));
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.escalation_reason).toContain("No progress");
    expect(driver.calls.filter((s) => s === "implement")).toHaveLength(2);

    let sawHint = false;
    const resumed = standardScript({
      implement: (ctx) => {
        sawHint = ctx.brief.includes("Approver hint: return the product");
        writeGood(ctx);
      },
    });
    forge.comment(1, "alice", "/retry return the product");
    await engine(resumed).runUntilIdle();
    expect(sawHint).toBe(true);
    expect((await job()).state).toBe("in_review");
  });

  it("revises the approved spec of an escalated job in place with /revise", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const broken = standardScript({
      implement: (ctx) => {
        ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return 0;\n}\n");
        ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
        ctx.write(".codeplant/out/implement.json", IMPLEMENT);
      },
    });
    await approveSpec(engine(broken));
    const before = await job();
    expect(before.state).toBe("escalated");

    let sawCurrentSpec = false;
    let sawNote = false;
    const revised = standardScript({
      grill: (ctx) => {
        sawCurrentSpec = existsSync(join(ctx.workspace, ".codeplant/in/current-spec.md"));
        sawNote = ctx.brief.includes("revise the approved spec: say it returns the exact product");
        ctx.write(".codeplant/out/spec.md", spec(1, ac("AC-1", "it returns the exact product")));
      },
    });
    forge.comment(1, "alice", "/revise say it returns the exact product");
    await engine(revised).runUntilIdle();
    const after = await job();
    expect(sawCurrentSpec).toBe(true);
    expect(sawNote).toBe(true);
    expect(after.state).toBe("awaiting_approval");
    expect(after.approved_spec_hash).toBeNull();
    expect(after.spec_hash).not.toBe(before.spec_hash);
    expect(forge.commentsOn(1).at(-1)?.body).toContain("the exact product");

    forge.comment(1, "alice", "/approve-spec");
    // The earlier implementation is kept (as with /replan), so the new plan edits existing files.
    const existing = PLAN.replace('"+src/multiply.mjs", "+test/multiply.test.mjs"', '"src/multiply.mjs", "test/multiply.test.mjs"');
    await engine(standardScript({ plan: (ctx) => ctx.write(".codeplant/out/plan.md", existing), implement: writeGood })).runUntilIdle();
    expect((await job()).state).toBe("in_review");
  });

  it("escalates at once with the agent's message when the agent cannot run", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    let calls = 0;
    const broken = {
      name: "broken",
      async run() {
        calls++;
        return { exitCode: 1, timedOut: false, durationMs: 1, error: "Failed to authenticate" };
      },
    };
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [{ id: "app", repo: "acme/app", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"] }],
    });
    await new Engine({ config, store, forge: () => forge, driver: () => broken }).runUntilIdle();
    const j = await job();
    expect(calls).toBe(1);
    expect(j.state).toBe("escalated");
    expect(j.resume_state).toBe("grilling");
    expect(j.escalation_reason).toContain("grill agent could not run");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("Failed to authenticate");
  });

  it("asks a human to approve a plan that touches protected paths", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const plan = PLAN.replace('"+test/multiply.test.mjs"]', '"+test/multiply.test.mjs", "+db/seed.sql"]');
    const e = engine(standardScript({ plan: (ctx) => ctx.write(".codeplant/out/plan.md", plan) }));
    await approveSpec(e);
    expect((await job()).state).toBe("awaiting_plan_approval");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("protected paths: db/seed.sql");
    forge.comment(1, "alice", "/approve-plan");
    await e.runUntilIdle();
    expect((await job()).state).toBe("in_review");
  });

  it("sends the job back to Plan once when Implement needs a protected file the plan does not list", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const withSeed = PLAN.replace('"+test/multiply.test.mjs"]', '"+test/multiply.test.mjs", "+db/seed.sql"]');
    let planRuns = 0;
    let replanBrief = "";
    const driver = standardScript({
      plan: (ctx) => {
        planRuns++;
        if (planRuns === 2) replanBrief = readFileSync(join(ctx.workspace, ".codeplant/in/brief.md"), "utf8");
        ctx.write(".codeplant/out/plan.md", planRuns === 1 ? PLAN : withSeed);
      },
      implement: (ctx) => {
        writeGood(ctx);
        ctx.write("db/seed.sql", "insert into t values (1);\n");
      },
    });
    const e = engine(driver);
    await approveSpec(e);
    expect(planRuns).toBe(2);
    expect(replanBrief).toContain("db/seed.sql");
    const waiting = await job();
    expect(waiting.state).toBe("awaiting_plan_approval");
    expect(waiting.auto_replanned).toBe(true);
    expect((await events()).filter((ev) => ev.type === "auto_replan").map((ev) => ev.data.files)).toEqual([["db/seed.sql"]]);
    expect((await events()).some((ev) => ev.type === "escalated")).toBe(false);
    forge.comment(1, "alice", "/approve-plan");
    await e.runUntilIdle();
    expect((await job()).state).toBe("in_review");
  });

  it("escalates when Implement needs an unplanned protected file a second time", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript({
      implement: (ctx) => {
        writeGood(ctx);
        ctx.write("db/seed.sql", "insert into t values (1);\n");
      },
    });
    await approveSpec(engine(driver));
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.escalation_reason).toContain("guardrails");
    expect((await events()).filter((ev) => ev.type === "auto_replan")).toHaveLength(1);
  });

  it("sends a spec back when it marks a criterion e2e and the recipe has no e2e command", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    let specs = 0;
    const driver = standardScript({
      grill: (ctx) => {
        if (!ctx.brief.includes("reply (comment")) return ctx.write(".codeplant/out/round.md", ROUND);
        specs++;
        const text = spec(1);
        ctx.write(".codeplant/out/spec.md", specs === 1 ? text.replace("verification: automated-test", "verification: e2e") : text);
      },
    });
    const e = engine(driver);
    await e.runUntilIdle();
    forge.comment(1, "alice", "Q1 yes");
    await e.runUntilIdle();
    expect(specs).toBe(2);
    const rejected = (await events()).filter((ev) => ev.type === "output_rejected");
    expect(JSON.stringify(rejected.map((r) => r.data))).toContain("AC-1 use `e2e`, but this repo's recipe has no `commands.e2e`");
    expect((await job()).state).toBe("awaiting_approval");
  });

  it("fails Verify when the new tests also pass without the change (base-fails/head-passes)", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const vacuous = "// AC-1 multiplies two numbers\nif (2 * 3 !== 6) throw new Error('AC-1 failed');\n";
    const driver = standardScript({
      implement: (ctx) => {
        ctx.write("src/multiply.mjs", MULTIPLY);
        ctx.write("test/multiply.test.mjs", ctx.run === 1 ? vacuous : MULTIPLY_TEST);
        ctx.write(".codeplant/out/implement.json", IMPLEMENT);
      },
    });
    await approveSpec(engine(driver));
    const verifies = (await events()).filter((ev) => ev.type === "verify");
    expect(verifies.map((v) => v.data.result)).toEqual(["fail", "pass"]);
    expect(JSON.stringify(verifies[0]!.data)).toContain('"id":"basefail.AC-1","result":"fail"');
    expect((await job()).state).toBe("in_review");
  });

  it("fails closed as MISCONFIGURED when the recipe lacks what a gate needs", async () => {
    const recipe = RECIPE.replace("  test_select: node test/run.mjs {tag}\n", "");
    writeFiles(local, { ".codeplant/recipe.yml": recipe });
    await git(local, ...ID, "commit", "--quiet", "-am", "drop test_select");
    await git(local, "push", "--quiet", "origin", "HEAD:main");
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    await approveSpec(engine(standardScript({ implement: writeGood })));
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.escalation_reason).toContain("MISCONFIGURED");
  });

  it("sends blocking review findings back to Implement", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    let sawFinding = false;
    const driver = standardScript({
      implement: (ctx) => {
        if (ctx.run === 2) sawFinding = existsSync(join(ctx.workspace, ".codeplant/in/review-findings.json"));
        writeGood(ctx);
      },
      review: (ctx) => {
        if (ctx.run > 1) return noFindings(ctx);
        ctx.write(
          ".codeplant/out/review-findings.json",
          JSON.stringify({ contract: "codeplant/0.1", lens: "spec", findings: [{ id: "F1", severity: "blocking", file: "src/multiply.mjs", summary: "AC-1 ignores floats" }] }),
        );
      },
    });
    await approveSpec(engine(driver));
    expect(sawFinding).toBe(true);
    expect(driver.calls.filter((c) => c === "review")).toHaveLength(2);
    expect((await job()).state).toBe("in_review");
  });

  it("runs review lenses in parallel and puts non-blocking findings in the change request", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript({
      implement: writeGood,
      review: (ctx) => {
        const lens = /Your lens: \*\*(\w+)\*\*/.exec(ctx.brief)![1];
        ctx.write(
          ".codeplant/out/review-findings.json",
          JSON.stringify({ contract: "codeplant/0.1", lens, findings: [{ id: "F1", severity: "nit", file: "src/multiply.mjs", line: 2, summary: "consider a doc comment" }] }),
        );
      },
    });
    await approveSpec(engine(driver, { review: { lenses: ["spec", "standards", "security"] } }));
    expect(driver.calls.filter((c) => c === "review")).toHaveLength(3);
    const body = forge.changeRequests[0]!.body;
    // Identical findings from three lenses are de-duplicated.
    expect(body.match(/consider a doc comment/g)).toHaveLength(1);
  });

  it("handles /fix on the change request and re-verifies when someone else pushes", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    let fixBrief = "";
    const driver = standardScript({
      implement: (ctx) => {
        if (ctx.run === 2) {
          fixBrief = ctx.brief;
          ctx.write("src/multiply.mjs", "/** Product of a and b. */\n" + MULTIPLY);
          ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
          ctx.write(".codeplant/out/implement.json", IMPLEMENT);
        } else writeGood(ctx);
      },
    });
    const e = engine(driver);
    await approveSpec(e);
    const cr = forge.changeRequests[0]!;
    const first = (await job()).verified_head_sha;

    forge.crComment(cr.number, "alice", "Please add a doc comment to multiply.");
    forge.crComment(cr.number, "alice", "/fix");
    await e.runUntilIdle();
    expect(fixBrief).toContain("Please add a doc comment to multiply.");
    const fixed = await job();
    expect(fixed.state).toBe("in_review");
    expect(fixed.verified_head_sha).not.toBe(first);
    expect(forge.changeRequests).toHaveLength(1);
    expect(cr.body).toContain(fixed.verified_head_sha!.slice(0, 12));

    // A human pushes to the branch: the evidence no longer applies, so codeplant re-verifies.
    const other = join(root, "other");
    await git(root, "clone", "--quiet", "-b", "codeplant/1", origin, other);
    writeFiles(other, { "README.md": "# sample, edited\n" });
    await git(other, ...ID, "commit", "--quiet", "-am", "human edit");
    await git(other, "push", "--quiet", "origin", "HEAD:codeplant/1");
    const pushed = await git(other, "rev-parse", "HEAD");
    await e.runUntilIdle();
    const after = await job();
    expect((await events()).map((ev) => ev.type)).toContain("evidence_invalidated");
    expect(after.state).toBe("in_review");
    expect(after.verified_head_sha).toBe(pushed);
  });

  it("writes holdout tests in a separate worktree and runs them in Verify", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const holdoutTest = 'import { multiply } from "../../src/multiply.mjs";\n// AC-1 holdout\nif (multiply(-2, 3) !== -6) throw new Error("AC-1 holdout failed");\n';
    let implementSawHoldout = true;
    const driver = standardScript({
      holdout: (ctx) => {
        ctx.write(".codeplant/out/holdout/test/holdout/multiply.test.mjs", holdoutTest);
        ctx.write(".codeplant/out/holdout.json", JSON.stringify({ contract: "codeplant/0.1", tests: [{ ac: "AC-1", file: "test/holdout/multiply.test.mjs", name: "AC-1 holdout" }] }));
      },
      implement: (ctx) => {
        implementSawHoldout = existsSync(join(ctx.workspace, "test/holdout/multiply.test.mjs"));
        writeGood(ctx);
      },
    });
    await approveSpec(engine(driver, { holdout: { enabled: true } }));
    expect(implementSawHoldout).toBe(false);
    expect(driver.calls).toContain("holdout");
    expect(forge.changeRequests[0]!.body).toContain("| holdout.AC-1 | pass |");
  });

  it("rewrites holdout tests once when only they fail the same way twice, then verifies with the new ones", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const wrong = 'import { multiply } from "../../src/multiply.mjs";\n// AC-1 holdout\nif (multiply(-2, 3) !== 7) throw new Error("AC-1 holdout failed");\n';
    const right = wrong.replace("!== 7", "!== -6");
    let holdoutRuns = 0;
    let sawPrevious = false;
    let rewriteBrief = "";
    const driver = standardScript({
      holdout: (ctx) => {
        holdoutRuns++;
        if (holdoutRuns === 2) {
          sawPrevious = existsSync(join(ctx.workspace, ".codeplant/in/previous-holdout/test/holdout/multiply.test.mjs"));
          rewriteBrief = readFileSync(join(ctx.workspace, ".codeplant/in/brief.md"), "utf8");
        }
        ctx.write(".codeplant/out/holdout/test/holdout/multiply.test.mjs", holdoutRuns === 1 ? wrong : right);
        ctx.write(".codeplant/out/holdout.json", JSON.stringify({ contract: "codeplant/0.1", tests: [{ ac: "AC-1", file: "test/holdout/multiply.test.mjs", name: "AC-1 holdout" }] }));
      },
      implement: writeGood,
    });
    await approveSpec(engine(driver, { holdout: { enabled: true } }));
    expect(holdoutRuns).toBe(2);
    expect(sawPrevious).toBe(true);
    expect(rewriteBrief).toContain("This is a rewrite.");
    expect(rewriteBrief).toContain("holdout-failures.md");
    const j = await job();
    expect(j.state).toBe("in_review");
    expect(j.holdout_rewritten).toBe(true);
    expect((await events()).filter((ev) => ev.type === "holdout_rewrite")).toHaveLength(1);
    expect(forge.changeRequests[0]!.body).toContain("| holdout.AC-1 | pass |");
  });

  it("escalates when the rewritten holdout tests fail the same way twice again", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const wrong = 'import { multiply } from "../../src/multiply.mjs";\n// AC-1 holdout\nif (multiply(-2, 3) !== 7) throw new Error("AC-1 holdout failed");\n';
    let holdoutRuns = 0;
    const driver = standardScript({
      holdout: (ctx) => {
        holdoutRuns++;
        ctx.write(".codeplant/out/holdout/test/holdout/multiply.test.mjs", wrong);
        ctx.write(".codeplant/out/holdout.json", JSON.stringify({ contract: "codeplant/0.1", tests: [{ ac: "AC-1", file: "test/holdout/multiply.test.mjs", name: "AC-1 holdout" }] }));
      },
      implement: writeGood,
    });
    await approveSpec(engine(driver, { holdout: { enabled: true }, limits: { station_retries: 1, repair_retries: 5 } }));
    expect(holdoutRuns).toBe(2);
    const j = await job();
    expect(j.state).toBe("escalated");
    expect(j.escalation_reason).toContain("No progress");
  });

  /** Stores the brief each station receives, keyed by station, before the scripted handler runs. */
  function recordBriefs(driver: ScriptedDriver): Map<string, string> {
    const briefs = new Map<string, string>();
    const run = driver.run.bind(driver);
    driver.run = async (req) => {
      briefs.set(req.station, readFileSync(join(req.workspace, ".codeplant/in/brief.md"), "utf8"));
      return run(req);
    };
    return briefs;
  }

  const writingStyle = `## Writing style\n\n${loadSkill("plain-english")}\n`;

  it("AC-4 every station brief contains the Writing style section", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const holdoutTest = 'import { multiply } from "../../src/multiply.mjs";\n// AC-1 holdout\nif (multiply(-2, 3) !== -6) throw new Error("AC-1 holdout failed");\n';
    const driver = standardScript({
      holdout: (ctx) => {
        ctx.write(".codeplant/out/holdout/test/holdout/multiply.test.mjs", holdoutTest);
        ctx.write(".codeplant/out/holdout.json", JSON.stringify({ contract: "codeplant/0.1", tests: [{ ac: "AC-1", file: "test/holdout/multiply.test.mjs", name: "AC-1 holdout" }] }));
      },
      implement: writeGood,
    });
    const briefs = recordBriefs(driver);
    await approveSpec(engine(driver, { holdout: { enabled: true } }));
    expect((await job()).state).toBe("in_review");
    for (const station of ["grill", "plan", "holdout", "implement", "review"]) {
      expect(briefs.get(station), station).toContain(writingStyle);
    }
  });

  it("AC-4 the reproduce station brief contains the Writing style section", async () => {
    forge.addTicket(1, "multiply is missing", "multiply(2, 3) throws", "alice");
    const bugSpec = spec(1).replace("work_type: feature", "work_type: bug").replace("acceptance_criteria:", 'repro:\n  steps: ["call multiply(2, 3)"]\n  expected: "6"\n  actual: "throws"\nacceptance_criteria:');
    const driver = standardScript({
      grill: (ctx) => ctx.write(".codeplant/out/spec.md", bugSpec),
      reproduce: (ctx) => {
        ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
        ctx.write(
          ".codeplant/out/repro.json",
          JSON.stringify({ contract: "codeplant/0.1", mode: "automated", ac: "AC-1", test: { file: "test/multiply.test.mjs", name: "AC-1 multiplies two numbers", expected_failure: "multiply.mjs" } }),
        );
      },
      // The reproduce station already added the test, so the plan only changes it.
      plan: (ctx) => ctx.write(".codeplant/out/plan.md", PLAN.replace("+test/multiply.test.mjs", "test/multiply.test.mjs")),
      implement: writeGood,
    });
    const briefs = recordBriefs(driver);
    await approveSpec(engine(driver));
    expect(driver.calls).toEqual(["grill", "reproduce", "plan", "implement", "review"]);
    expect(driver.calls).toContain("reproduce");
    expect((await events()).filter((ev) => ev.type === "output_rejected")).toEqual([]);
    expect(briefs.get("reproduce")).toContain(writingStyle);
  });

  it("AC-7 accepts a round that breaks a plain-English rule", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const longSentence =
      "Should the new multiply helper that we are going to add to the math module accept floating point numbers as well as integers, " +
      "and should it also quietly handle strings that look like numbers, which some of the older callers in the code base still pass in, " +
      "or should it throw an error for every input that is not already a number?";
    expect(longSentence.split(/\s+/).length).toBeGreaterThanOrEqual(60);
    const driver = standardScript({
      grill: (ctx) => ctx.write(".codeplant/out/round.md", ROUND.replace("Should multiply accept floats as well as integers?", JSON.stringify(longSentence))),
    });
    await engine(driver).runUntilIdle();
    expect((await job()).state).toBe("awaiting_reply");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("quietly handle strings that look like numbers");
    expect(driver.calls).toEqual(["grill"]);
    expect((await events()).filter((ev) => ev.type === "output_rejected")).toEqual([]);
  });

  it("AC-3 squash merge queue uses the current forge title and the ticket body", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const e = engine(standardScript({ implement: writeGood }), { merge: { method: "squash" } });
    await e.runUntilIdle();
    forge.comment(1, "alice", "Q1 yes");
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();
    expect((await job()).state).toBe("in_review");
    const cr = forge.changeRequests[0]!;
    expect(cr.title).not.toBe("Edited by a human");
    forge.setChangeRequestTitle(cr.number, "Edited by a human");
    forge.crComment(cr.number, "alice", "/merge");
    await e.runUntilIdle();
    expect((await job()).state).toBe("merged");
    expect(forge.mergeCalls).toEqual([{ number: cr.number, expectedHeadSha: (await job()).verified_head_sha }]);
    expect(forge.mergeOptions).toEqual([
      { number: cr.number, method: "squash", commit: { title: "Edited by a human", body: "codeplant ticket: github:acme/app#1" } },
    ]);
  });

  it("ejects a change request that conflicts with another in the same merge batch", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    forge.addTicket(2, "Add multiply too", "Also multiply.", "alice");
    const driver = standardScript({
      implement: (ctx) => {
        writeGood(ctx);
        if (ctx.brief.includes("app-2")) ctx.write("src/multiply.mjs", "// variant\n" + MULTIPLY);
      },
    });
    const e = engine(driver);
    await e.runUntilIdle();
    for (const t of [1, 2]) forge.comment(t, "alice", "Q1 yes");
    await e.runUntilIdle();
    for (const t of [1, 2]) forge.comment(t, "alice", "/approve-spec");
    await e.runUntilIdle();
    expect(forge.changeRequests).toHaveLength(2);
    for (const cr of forge.changeRequests) forge.crComment(cr.number, "alice", "/merge");
    await e.runUntilIdle();
    expect((await job("app-1")).state).toBe("merged");
    const second = await job("app-2");
    // Ejected back to Implement; its branch no longer rebases cleanly, so a human decides.
    expect((await events("app-2")).some((ev) => ev.type === "merge_queue" && ev.data.action === "ejected")).toBe(true);
    expect(second.state).toBe("escalated");
    expect(second.escalation_reason).toContain("rebases cleanly");
  });

  it("lets Grill decline a ticket that does not fit the factory", async () => {
    forge.addTicket(1, "Rewrite everything in Rust", "all of it", "alice");
    const driver = standardScript({
      grill: (ctx) => ctx.write(".codeplant/out/decline.json", JSON.stringify({ contract: "codeplant/0.1", reasons: ["far too large for one change"] })),
    });
    await engine(driver).runUntilIdle();
    expect((await job()).state).toBe("declined");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("far too large");
  });

  it("holds new implementation work while the review queue is full", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    forge.addTicket(2, "Add multiply again", "Also multiply.", "alice");
    const e = engine(standardScript({ implement: writeGood }), { limits: { review_queue_cap: 1 } });
    await e.runUntilIdle();
    forge.comment(1, "alice", "Q1 yes");
    forge.comment(2, "alice", "Q1 yes");
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    forge.comment(2, "alice", "/approve-spec");
    await e.runUntilIdle();
    const states = [(await job("app-1")).state, (await job("app-2")).state].sort();
    expect(states).toEqual(["implementing", "in_review"]);
    expect((await store.listJobs()).find((j) => j.state === "implementing")?.note).toBe("held: review queue full");
  });

  describe("large features: split behind a feature flag", () => {
    const FLAG_RECIPE = `${RECIPE}feature_flags:\n  guide: |\n    Flags live in src/flags.mjs as \`export const flags = { name: false }\`. Code checks \`flags.name\`; tests set \`flags.name = true\`.\n`;
    const twoAcs = ac("AC-1", "multiply returns the product") + ac("AC-2", "square returns the square");
    const splitPlan = (group1Files = 10) => `---
contract: codeplant/0.1
approach: Multiply first, then square behind a flag.
steps:
  - id: S1
    description: multiply
    files: ["+src/multiply.mjs", "+test/multiply.test.mjs"]
    covers: [AC-1]
  - id: S2
    description: square
    files: ["+src/square.mjs", "+src/flags.mjs", "+test/square.test.mjs"]
    covers: [AC-2]
size: { files: 20, est_lines: 600 }
flag: square
split:
  - acs: [AC-1]
    size: { files: 10, est_lines: 300 }
  - acs: [AC-2]
    depends_on: [0]
    size: { files: ${group1Files}, est_lines: 300 }
---
`;
    const squarePlan = `---
contract: codeplant/0.1
approach: Square via multiply, behind the square flag.
steps:
  - id: S1
    description: square
    files: ["+src/square.mjs", "+src/flags.mjs", "+test/square.test.mjs"]
    covers: [AC-2]
size: { files: 3, est_lines: 12 }
---
`;
    const removalPlan = `---
contract: codeplant/0.1
approach: Drop the square flag.
steps:
  - id: S1
    description: remove the flag check and the flag
    files: ["src/square.mjs", "src/flags.mjs", "test/square.test.mjs"]
    covers: [AC-1, AC-2]
size: { files: 3, est_lines: 10 }
---
`;
    const briefs: Record<string, string> = {};

    async function useFlagRecipe() {
      writeFiles(local, { ".codeplant/recipe.yml": FLAG_RECIPE });
      await git(local, ...ID, "commit", "--quiet", "-am", "Describe feature flags");
      await git(local, "push", "--quiet", "origin", "HEAD:main");
    }

    function featureScript(plan = splitPlan()) {
      return standardScript(featureHandlers(plan));
    }

    function featureHandlers(plan = splitPlan()) {
      return {
        grill: (ctx) => ctx.write(".codeplant/out/spec.md", spec(1, twoAcs)),
        plan: (ctx) => {
          if (ctx.brief.includes("removal of the feature flag")) ctx.write(".codeplant/out/plan.md", removalPlan);
          else if (ctx.brief.includes("Plan ONLY for AC-2")) ctx.write(".codeplant/out/plan.md", squarePlan);
          else if (ctx.brief.includes("Plan ONLY for AC-1")) ctx.write(".codeplant/out/plan.md", PLAN);
          else ctx.write(".codeplant/out/plan.md", plan);
        },
        implement: (ctx) => {
          const tests = [
            { ac: "AC-1", file: "test/multiply.test.mjs", name: "AC-1 multiplies two numbers" },
            { ac: "AC-2", file: "test/square.test.mjs", name: "AC-2 squares" },
          ];
          if (ctx.brief.includes("Your job: remove the flag")) {
            briefs.removal = ctx.brief;
            ctx.write("src/square.mjs", 'import { multiply } from "./multiply.mjs";\nexport const square = (a) => multiply(a, a);\n');
            ctx.write("src/flags.mjs", "export const flags = {};\n");
            ctx.write("test/square.test.mjs", 'import { square } from "../src/square.mjs";\n// AC-2 squares\nif (square(3) !== 9) throw new Error("AC-2 failed");\n');
            ctx.write(".codeplant/out/implement.json", implementReport(tests));
          } else if (ctx.brief.includes("Your acceptance criteria: AC-2")) {
            briefs.square = ctx.brief;
            ctx.write("src/flags.mjs", "export const flags = { square: false };\n");
            ctx.write(
              "src/square.mjs",
              'import { flags } from "./flags.mjs";\nimport { multiply } from "./multiply.mjs";\nexport const square = (a) => {\n  if (!flags.square) throw new Error("square is off");\n  return multiply(a, a);\n};\n',
            );
            ctx.write("test/square.test.mjs", 'import { flags } from "../src/flags.mjs";\nimport { square } from "../src/square.mjs";\n// AC-2 squares\nflags.square = true;\nif (square(3) !== 9) throw new Error("AC-2 failed");\n');
            ctx.write(".codeplant/out/implement.json", implementReport([tests[1]!]));
          } else writeGood(ctx);
        },
      } satisfies Parameters<typeof standardScript>[0];
    }

    const crFor = (head: string) => forge.changeRequests.find((c) => c.head === head)!;

    it("ships each part behind the flag, then removes the flag on /release", async () => {
      await useFlagRecipe();
      forge.addTicket(1, "Add multiply and square", "Two helpers.", "alice");
      const e = engine(featureScript());
      await e.runUntilIdle();
      forge.comment(1, "alice", "/approve-spec");
      await e.runUntilIdle();
      // Over budget as a whole (20 files) but each group is within it, so no plan approval is needed.
      expect((await job("app-1")).state).toBe("done");
      expect((await job("app-1")).feature_flag).toBe("square");
      expect(forge.commentsOn(1).some((c) => c.body.includes("merges behind the feature flag `square`"))).toBe(true);
      expect((await job("app-1-a")).state).toBe("in_review");
      expect((await job("app-1-b")).state).toBe("planning");
      expect(crFor("codeplant/1-a").body).toContain("Behind the feature flag `square`");

      forge.crComment(crFor("codeplant/1-a").number, "alice", "/merge");
      await e.runUntilIdle();
      expect((await job("app-1-b")).state).toBe("in_review");
      expect(briefs.square).toContain("behind the feature flag `square`");
      expect(briefs.square).toContain(".codeplant/in/feature-flags.md");
      const report = JSON.parse(readFileSync(join(root, "data", "jobs", "app-1-b", "verify-report.json"), "utf8"));
      expect(report.checks.find((c: { id: string }) => c.id === "flag.default-off")).toMatchObject({ result: "pass" });

      forge.crComment(crFor("codeplant/1-b").number, "alice", "/merge");
      await e.runUntilIdle();
      expect((await job("app-1-b")).state).toBe("merged");
      // Every part merged, but the flag is still there: the ticket waits for /release.
      expect((await job("app-1-flag")).state).toBe("awaiting_release");
      expect(forge.closedTickets).toEqual([]);
      expect(forge.tickets.get(1)!.labels).toContain("codeplant:awaiting-approval");
      expect(forge.commentsOn(1).at(-1)?.body).toContain("ready to release");

      forge.comment(1, "alice", "/release");
      await e.runUntilIdle();
      expect((await job("app-1-flag")).state).toBe("in_review");
      expect(briefs.removal).toContain("remove the flag");
      const removal = crFor("codeplant/1-flag");
      expect(removal.title).toContain("[remove flag square]");
      expect(removal.body).toContain("Removes the released feature flag `square`");
      expect(removal.body).toContain("n/a (flag removal)");

      forge.crComment(removal.number, "alice", "/merge");
      await e.runUntilIdle();
      expect((await job("app-1-flag")).state).toBe("merged");
      expect(forge.closedTickets).toEqual([1]);
      expect(forge.commentsOn(1).at(-1)?.body).toContain("`square` is removed");
    });

    describe("sub-issues for split parts", () => {
      const threeAcs = twoAcs + ac("AC-3", "cube returns the cube");
      const threePlan = `---
contract: codeplant/0.1
approach: Multiply, square and cube behind a flag.
steps:
  - id: S1
    description: multiply
    files: ["+src/multiply.mjs", "+test/multiply.test.mjs"]
    covers: [AC-1]
  - id: S2
    description: square
    files: ["+src/square.mjs", "+src/flags.mjs", "+test/square.test.mjs"]
    covers: [AC-2]
  - id: S3
    description: cube
    files: ["+src/cube.mjs", "+test/cube.test.mjs"]
    covers: [AC-3]
size: { files: 30, est_lines: 900 }
flag: square
split:
  - acs: [AC-1]
    size: { files: 10, est_lines: 300 }
  - acs: [AC-2]
    depends_on: [0]
    size: { files: 10, est_lines: 300 }
  - acs: [AC-3]
    depends_on: [0]
    size: { files: 10, est_lines: 300 }
---
`;
      const cubePlan = `---
contract: codeplant/0.1
approach: Cube behind the flag.
steps:
  - id: S1
    description: cube
    files: ["+src/cube.mjs", "+test/cube.test.mjs"]
    covers: [AC-3]
size: { files: 2, est_lines: 8 }
---
`;
      const parallelPlan = splitPlan().replace("    depends_on: [0]\n", "");
      const statusOf = (ticket: number) => forge.tickets.get(ticket)!.labels.filter((l) => l.startsWith("codeplant:"));

      async function startSplit(script: ScriptedDriver) {
        await useFlagRecipe();
        forge.addTicket(1, "Add multiply and square", "Two helpers.", "alice");
        const e = engine(script);
        await e.runUntilIdle();
        forge.comment(1, "alice", "/approve-spec");
        await e.runUntilIdle();
        return e;
      }

      it("AC-1 a plan that splits into three groups creates three linked sub-issues with the trigger label and the part criteria", async () => {
        setFlag("sub_issues", true);
        const base = featureHandlers(threePlan);
        const e = await startSplit(
          standardScript({
            ...base,
            grill: (ctx) => ctx.write(".codeplant/out/spec.md", spec(1, threeAcs)),
            plan: (ctx) => {
              if (ctx.brief.includes("Plan ONLY for AC-3")) ctx.write(".codeplant/out/plan.md", cubePlan);
              else base.plan(ctx);
            },
          }),
        );
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
        forge.comment(1, "alice", "/approve-plan");
        await e.runUntilIdle();
        expect((await job("app-1")).state).toBe("done");
        expect(forge.subIssueLinks).toEqual([
          { parent: 1, child: 2 },
          { parent: 1, child: 3 },
          { parent: 1, child: 4 },
        ]);
        for (const [n, part, acId] of [[2, "a", "AC-1"], [3, "b", "AC-2"], [4, "c", "AC-3"]] as const) {
          const t = forge.tickets.get(n)!;
          expect(t.title).toBe(`Add multiply and square (part ${part})`);
          expect(t.labels).toContain("codeplant");
          expect(t.body).toContain(`**${acId}**`);
          expect(t.body).toContain("github:acme/app#1");
          expect(t.body).toContain("<!-- codeplant -->");
          expect((await job(`app-1-${part}`)).sub_issue).toBe(n);
        }
        expect(forge.tickets.get(3)!.body).not.toContain("AC-1");
      });

      it("AC-6 a part job with a sub-issue posts its plan on the sub-issue and not on the parent ticket", async () => {
        setFlag("sub_issues", true);
        await startSplit(featureScript());
        expect((await job("app-1-a")).sub_issue).toBe(2);
        expect(forge.commentsOn(2).some((c) => c.body.includes("### codeplant · plan"))).toBe(true);
        expect(forge.commentsOn(1).some((c) => c.body.includes("### codeplant · plan"))).toBe(false);
      });

      it("AC-7 a part job with a sub-issue carries its status label on the sub-issue and the parent labels do not change", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers();
        let parentLabels: string[] | null = null;
        const e = await startSplit(
          standardScript({
            ...script,
            implement: (ctx) => {
              if (ctx.brief.includes("Your acceptance criteria: AC-1")) parentLabels ??= [...forge.tickets.get(1)!.labels];
              script.implement(ctx);
            },
          }),
        );
        forge.comment(1, "alice", "/approve-plan");
        await e.runUntilIdle();
        expect(parentLabels).not.toBeNull();
        expect((await job("app-1-a")).state).toBe("in_review");
        expect(statusOf(2)).toEqual(["codeplant:in-review"]);
        expect(statusOf(3)).toEqual(["codeplant:in-progress"]);
        expect(forge.tickets.get(1)!.labels).toEqual(parentLabels);
        await e.runUntilIdle();
        expect(forge.tickets.get(1)!.labels).toEqual(parentLabels);
      });

      it("AC-8 /retry on the first sub-issue moves only the first escalated part job out of escalated", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers(parallelPlan);
        let fixed = false;
        const e = await startSplit(
          standardScript({
            ...script,
            plan: (ctx) => {
              if (ctx.brief.includes("Plan ONLY") && !fixed) ctx.write(".codeplant/out/plan.md", "not a plan");
              else script.plan(ctx);
            },
          }),
        );
        expect((await job("app-1-a")).state).toBe("escalated");
        expect((await job("app-1-b")).state).toBe("escalated");
        expect(forge.commentsOn(2).some((c) => c.body.includes("needs a human"))).toBe(true);
        expect(forge.commentsOn(3).some((c) => c.body.includes("needs a human"))).toBe(true);
        fixed = true;
        forge.comment(2, "alice", "/retry");
        await e.runUntilIdle();
        expect((await job("app-1-a")).state).not.toBe("escalated");
        expect((await job("app-1-b")).state).toBe("escalated");
      });

      it("AC-16 intake does not start a job for a sub-issue that a part job owns", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        expect((await job("app-1-b")).sub_issue).toBe(3);
        forge.relabel(3, "alice");
        await e.runUntilIdle();
        const jobs = await store.listJobs({ projectId: "app" });
        expect(jobs.filter((j) => j.ticket_number === 3)).toEqual([]);
        expect(await store.getJob("app-3")).toBeUndefined();
      });

      it("AC-18 part jobs with no sub-issue keep the parent ticket for commands, labels and closing", async () => {
        const script = featureHandlers();
        let badSquare = true;
        const e = await startSplit(
          standardScript({
            ...script,
            plan: (ctx) => {
              if (ctx.brief.includes("Plan ONLY for AC-2") && badSquare) ctx.write(".codeplant/out/plan.md", "not a plan");
              else script.plan(ctx);
            },
          }),
        );
        // Split the old way, with the flag off: no sub-issues.
        expect(forge.subIssueLinks).toEqual([]);
        expect((await job("app-1-a")).sub_issue).toBeUndefined();
        setFlag("sub_issues", true);

        forge.crComment(crFor("codeplant/1-a").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-b")).state).toBe("escalated");
        expect(forge.commentsOn(1).at(-1)?.body).toContain("needs a human");
        expect(statusOf(1)).toEqual(["codeplant:escalated"]);

        badSquare = false;
        forge.comment(1, "alice", "/retry");
        await e.runUntilIdle();
        expect((await job("app-1-b")).state).toBe("in_review");
        expect(statusOf(1)).toEqual(["codeplant:in-review"]);

        forge.crComment(crFor("codeplant/1-b").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-flag")).state).toBe("awaiting_release");
        expect(forge.closedTickets).toEqual([]);
        forge.comment(1, "alice", "/release");
        await e.runUntilIdle();
        forge.crComment(crFor("codeplant/1-flag").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-flag")).state).toBe("merged");
        expect(forge.closedTickets).toEqual([1]);
        expect(forge.subIssueLinks).toEqual([]);
      });

      const gateOf = async (id = "app-1") => {
        const gate = (await job(id)).gate_comment_id;
        return forge.commentsOn(1).find((c) => c.id === gate)?.body ?? "";
      };
      const summaries = (ticket = 1) => forge.commentsOn(ticket).filter((c) => c.body.includes("split plans ready for approval"));
      const approveParent = async (e: Awaited<ReturnType<typeof startSplit>>) => {
        forge.comment(1, "alice", "/approve-plan");
        await e.runUntilIdle();
      };

      it("AC-2 every part of a split with a dependent group plans at once and no part implements before /approve-plan on the parent", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers();
        const implemented: string[] = [];
        const e = await startSplit(
          standardScript({
            ...script,
            implement: (ctx) => {
              implemented.push(ctx.brief);
              script.implement(ctx);
            },
          }),
        );
        expect((await job("app-1-b")).depends_on).toEqual(["app-1-a"]);
        expect((await job("app-1-a")).state).toBe("awaiting_plan_approval");
        expect((await job("app-1-b")).state).toBe("awaiting_plan_approval");
        expect(forge.commentsOn(3).some((c) => c.body.includes("### codeplant · plan"))).toBe(true);
        expect(implemented).toEqual([]);
        await approveParent(e);
        expect(implemented.length).toBeGreaterThan(0);
        expect((await job("app-1-a")).state).toBe("in_review");
      });

      it("AC-3 a split feature with no triggers gets one parent gate comment with size, files, order and sub-issue link for each part", async () => {
        setFlag("sub_issues", true);
        await startSplit(featureScript());
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
        expect(summaries()).toHaveLength(1);
        const gate = await gateOf();
        expect(gate).toContain("split plans ready for approval");
        expect(gate).toContain("**`app-1-a`** (#2)");
        expect(gate).toContain("**`app-1-b`** (#3), after `app-1-a`");
        expect(gate).toContain("Size: 3 files, ~12 lines.");
        expect(gate).toContain("`+src/square.mjs`");
        expect(gate).toContain("**Plan triggers of the parent plan:**\n- none");
      });

      it("AC-4 a parent plan that trips a trigger splits at once and the parent gate lists that trigger", async () => {
        setFlag("sub_issues", true);
        await startSplit(featureScript(splitPlan(30)));
        expect(forge.subIssueLinks).toHaveLength(2);
        expect(forge.commentsOn(1).some((c) => c.body.includes("This plan needs a human check"))).toBe(false);
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
        const gate = await gateOf();
        expect(gate).toContain("**Plan triggers of the parent plan:**");
        expect(gate).toContain("split group 1: size 30 files");
      });

      it("AC-5 /approve-plan on the parent starts the independent part and starts the dependent part only after the first part merges", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        await approveParent(e);
        expect((await job("app-1")).state).toBe("done");
        expect((await job("app-1-a")).state).toBe("in_review");
        expect((await job("app-1-b")).state).toBe("awaiting_plan_approval");
        expect((await job("app-1-b")).plan_approved).toBe(true);
        forge.crComment(crFor("codeplant/1-a").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-a")).state).toBe("merged");
        expect((await job("app-1-b")).state).toBe("in_review");
      });

      it("AC-9 /replan on a sub-issue at the parent gate posts a new parent summary as the gate and an earlier /approve-plan does not approve the set", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        const firstGate = (await job("app-1")).gate_comment_id!;
        forge.comment(3, "alice", "/replan keep square small");
        forge.comment(1, "alice", "/approve-plan");
        await e.runUntilIdle();
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
        expect((await job("app-1-a")).state).toBe("awaiting_plan_approval");
        expect((await job("app-1-b")).state).toBe("awaiting_plan_approval");
        expect(summaries()).toHaveLength(2);
        expect((await job("app-1")).gate_comment_id).toBe(summaries().at(-1)!.id);
        expect((await job("app-1")).gate_comment_id).toBeGreaterThan(firstGate);
        await approveParent(e);
        expect((await job("app-1-a")).state).toBe("in_review");
      });

      it("AC-10 after set approval a /replan on an escalated part stops at a gate on its sub-issue and /approve-plan there starts only that part", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers(parallelPlan);
        let badSquare = true;
        let squareRuns = 0;
        const e = await startSplit(
          standardScript({
            ...script,
            implement: (ctx) => {
              if (!ctx.brief.includes("Your acceptance criteria: AC-2")) return script.implement(ctx);
              squareRuns++;
              if (badSquare) ctx.write(".codeplant/out/implement.json", "not json");
              else script.implement(ctx);
            },
          }),
        );
        await approveParent(e);
        expect((await job("app-1-a")).state).toBe("in_review");
        expect((await job("app-1-b")).state).toBe("escalated");
        badSquare = false;
        const runs = squareRuns;
        forge.comment(3, "alice", "/replan keep square small");
        await e.runUntilIdle();
        const b = await job("app-1-b");
        expect(b.state).toBe("awaiting_plan_approval");
        expect(forge.commentsOn(3).find((c) => c.id === b.gate_comment_id)?.body).toContain("comment `/approve-plan` here to start this part");
        expect(summaries()).toHaveLength(1);
        expect(squareRuns).toBe(runs);
        expect((await job("app-1-a")).state).toBe("in_review");
        forge.comment(3, "alice", "/approve-plan");
        await e.runUntilIdle();
        expect(squareRuns).toBeGreaterThan(runs);
        expect((await job("app-1-b")).state).not.toBe("awaiting_plan_approval");
        expect((await job("app-1-a")).state).toBe("in_review");
      });

      it("AC-11 a part that escalates in up-front planning escalates on its sub-issue, the parent gets a notice naming it, and no parent gate is posted", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers();
        await startSplit(
          standardScript({
            ...script,
            plan: (ctx) => {
              if (ctx.brief.includes("Plan ONLY for AC-2")) ctx.write(".codeplant/out/plan.md", "not a plan");
              else script.plan(ctx);
            },
          }),
        );
        expect((await job("app-1-b")).state).toBe("escalated");
        expect((await job("app-1-a")).state).toBe("awaiting_plan_approval");
        expect(forge.commentsOn(3).some((c) => c.body.includes("needs a human"))).toBe(true);
        expect(forge.commentsOn(1).some((c) => c.body.includes("`app-1-b` (#3) needs a human"))).toBe(true);
        expect(summaries()).toEqual([]);
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
      });

      it("AC-17 a bug plan that splits into two groups creates sub-issues, stops at the parent gate and gives no part a flag", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers(splitPlan().replace("flag: square\n", "").replace('"+test/multiply.test.mjs"', '"test/multiply.test.mjs"'));
        const bugSpec = spec(1, twoAcs)
          .replace("work_type: feature", "work_type: bug")
          .replace("acceptance_criteria:", 'repro:\n  steps: ["call multiply(2, 3)"]\n  expected: "6"\n  actual: "throws"\nacceptance_criteria:');
        await startSplit(
          standardScript({
            ...script,
            grill: (ctx) => ctx.write(".codeplant/out/spec.md", bugSpec),
            reproduce: (ctx) => {
              ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
              ctx.write(
                ".codeplant/out/repro.json",
                JSON.stringify({ contract: "codeplant/0.1", mode: "automated", ac: "AC-1", test: { file: "test/multiply.test.mjs", name: "AC-1 multiplies two numbers", expected_failure: "multiply.mjs" } }),
              );
            },
          }),
        );
        expect(forge.subIssueLinks).toEqual([
          { parent: 1, child: 2 },
          { parent: 1, child: 3 },
        ]);
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
        expect(summaries()).toHaveLength(1);
        expect((await job("app-1-a")).feature_flag).toBeNull();
        expect((await job("app-1-b")).feature_flag).toBeNull();
      });

      it("AC-21 the Plan brief of a part job lists every group's criteria, the group order and the flag", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers();
        let partBrief = "";
        await startSplit(
          standardScript({
            ...script,
            plan: (ctx) => {
              if (ctx.brief.includes("Plan ONLY for AC-1")) partBrief = ctx.brief;
              script.plan(ctx);
            },
          }),
        );
        expect(partBrief).toContain("split of `app-1`");
        expect(partBrief).toContain("Group `app-1-a`: AC-1.");
        expect(partBrief).toContain("Group `app-1-b`: AC-2 (after `app-1-a`).");
        expect(partBrief).toContain("Every part ships behind the feature flag `square`");
      });

      const notices = (ticket = 1) => forge.commentsOn(ticket).map((c) => c.body);

      it("AC-12 /abandon on the sub-issue of one part in review abandons only that part and leaves the other part in review", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers(parallelPlan);
        const e = await startSplit(
          standardScript({
            ...script,
            implement: (ctx) => {
              if (!ctx.brief.includes("Your acceptance criteria: AC-2")) return script.implement(ctx);
              // A square that does not need multiply, so both parts verify on their own.
              ctx.write("src/flags.mjs", "export const flags = { square: false };\n");
              ctx.write("src/square.mjs", 'import { flags } from "./flags.mjs";\nexport const square = (a) => {\n  if (!flags.square) throw new Error("square is off");\n  return a * a;\n};\n');
              ctx.write("test/square.test.mjs", 'import { flags } from "../src/flags.mjs";\nimport { square } from "../src/square.mjs";\n// AC-2 squares\nflags.square = true;\nif (square(3) !== 9) throw new Error("AC-2 failed");\n');
              ctx.write(".codeplant/out/implement.json", implementReport([{ ac: "AC-2", file: "test/square.test.mjs", name: "AC-2 squares" }]));
            },
          }),
        );
        await approveParent(e);
        expect((await job("app-1-a")).state).toBe("in_review");
        expect((await job("app-1-b")).state).toBe("in_review");
        forge.comment(3, "alice", "/abandon");
        await e.runUntilIdle();
        expect((await job("app-1-b")).state).toBe("abandoned");
        expect((await job("app-1-a")).state).toBe("in_review");
        expect((await job("app-1")).state).toBe("done");
        expect(forge.closedNotPlanned).toEqual([3]);
        expect(forge.commentsOn(1).some((c) => c.body.includes("`app-1-b` (#3) is abandoned"))).toBe(true);
      });

      it("AC-12 /abandon on one sub-issue abandons only that part, closes its sub-issue as not planned and posts a parent notice naming the part", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        await approveParent(e);
        expect((await job("app-1-a")).state).toBe("in_review");
        expect((await job("app-1-b")).state).toBe("awaiting_plan_approval");
        forge.comment(2, "alice", "/abandon");
        await e.runUntilIdle();
        expect((await job("app-1-a")).state).toBe("abandoned");
        expect((await job("app-1-b")).state).toBe("awaiting_plan_approval");
        expect((await job("app-1")).state).toBe("done");
        expect(forge.closedNotPlanned).toEqual([2]);
        expect(notices(1).some((b) => b.includes("`app-1-a` (#2) is abandoned"))).toBe(true);
        expect(forge.tickets.get(1)!.state).toBe("open");
      });

      it("AC-12 /abandon on a sub-issue at the parent gate abandons only that part", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        forge.comment(3, "alice", "/abandon");
        await e.runUntilIdle();
        expect((await job("app-1-b")).state).toBe("abandoned");
        expect((await job("app-1-a")).state).toBe("awaiting_plan_approval");
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
        expect(forge.closedNotPlanned).toEqual([3]);
        expect(notices(1).some((b) => b.includes("`app-1-b` (#3) is abandoned"))).toBe(true);
      });

      it("AC-13 /abandon on the parent ticket abandons every open part job and the parent job (at the parent gate and after set approval)", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        expect((await job("app-1")).state).toBe("awaiting_plan_approval");
        forge.comment(1, "alice", "/abandon");
        await e.runUntilIdle();
        expect((await job("app-1")).state).toBe("abandoned");
        expect((await job("app-1-a")).state).toBe("abandoned");
        expect((await job("app-1-b")).state).toBe("abandoned");
        expect(forge.closedNotPlanned.sort()).toEqual([2, 3]);
        expect(notices(1).some((b) => b.includes("is abandoned and its sub-issue"))).toBe(false);
      });

      it("AC-13 /abandon on the parent ticket after set approval abandons every open part job and the parent job", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        await approveParent(e);
        expect((await job("app-1")).state).toBe("done");
        expect((await job("app-1-a")).state).toBe("in_review");
        expect((await job("app-1-b")).state).toBe("awaiting_plan_approval");
        forge.comment(1, "alice", "/abandon");
        await e.runUntilIdle();
        expect((await job("app-1")).state).toBe("abandoned");
        expect((await job("app-1-a")).state).toBe("abandoned");
        expect((await job("app-1-b")).state).toBe("abandoned");
        expect(forge.closedNotPlanned.sort()).toEqual([2, 3]);
        expect(await store.getJob("app-1-flag")).toBeUndefined();
      });

      it("AC-14 a merged part closes its sub-issue and the parent ticket stays open until the flag-removal change request merges", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        await approveParent(e);
        forge.crComment(crFor("codeplant/1-a").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-a")).state).toBe("merged");
        expect(forge.closedTickets).toEqual([2]);
        forge.crComment(crFor("codeplant/1-b").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-b")).state).toBe("merged");
        expect(forge.closedTickets).toEqual([2, 3]);
        expect(forge.tickets.get(1)!.state).toBe("open");
        expect((await job("app-1-flag")).state).toBe("awaiting_release");
        forge.comment(1, "alice", "/release");
        await e.runUntilIdle();
        forge.crComment(crFor("codeplant/1-flag").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-flag")).state).toBe("merged");
        expect(forge.closedTickets).toEqual([2, 3, 1]);
      });

      it("AC-15 a split with no flag closes every sub-issue and the parent ticket when every part has merged", async () => {
        setFlag("sub_issues", true);
        const script = featureHandlers(splitPlan().replace("flag: square\n", "").replace('"+test/multiply.test.mjs"', '"test/multiply.test.mjs"'));
        const bugSpec = spec(1, twoAcs)
          .replace("work_type: feature", "work_type: bug")
          .replace("acceptance_criteria:", 'repro:\n  steps: ["call multiply(2, 3)"]\n  expected: "6"\n  actual: "throws"\nacceptance_criteria:');
        const e = await startSplit(
          standardScript({
            ...script,
            grill: (ctx) => ctx.write(".codeplant/out/spec.md", bugSpec),
            reproduce: (ctx) => {
              ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
              ctx.write(
                ".codeplant/out/repro.json",
                JSON.stringify({ contract: "codeplant/0.1", mode: "automated", ac: "AC-1", test: { file: "test/multiply.test.mjs", name: "AC-1 multiplies two numbers", expected_failure: "multiply.mjs" } }),
              );
            },
          }),
        );
        expect((await job("app-1-a")).feature_flag).toBeNull();
        await approveParent(e);
        forge.crComment(crFor("codeplant/1-a").number, "alice", "/merge");
        await e.runUntilIdle();
        expect(forge.closedTickets).toEqual([2]);
        forge.crComment(crFor("codeplant/1-b").number, "alice", "/merge");
        await e.runUntilIdle();
        expect((await job("app-1-b")).state).toBe("merged");
        expect(await store.getJob("app-1-flag")).toBeUndefined();
        expect(forge.closedTickets).toEqual([2, 3, 1]);
      });

      it("AC-22 /release on the parent after every part with a sub-issue merged creates the flag-removal job on the parent ticket", async () => {
        setFlag("sub_issues", true);
        const e = await startSplit(featureScript());
        await approveParent(e);
        forge.crComment(crFor("codeplant/1-a").number, "alice", "/merge");
        await e.runUntilIdle();
        forge.crComment(crFor("codeplant/1-b").number, "alice", "/merge");
        await e.runUntilIdle();
        const removal = await job("app-1-flag");
        expect(removal.state).toBe("awaiting_release");
        expect(removal.ticket_number).toBe(1);
        expect(removal.sub_issue ?? null).toBeNull();
        expect(forge.commentsOn(1).at(-1)?.body).toContain("ready to release");
        forge.comment(1, "alice", "/release");
        await e.runUntilIdle();
        expect((await job("app-1-flag")).state).toBe("in_review");
        expect(crFor("codeplant/1-flag").title).toContain("[remove flag square]");
      });
    });

    it("splits after /approve-plan when a group needs a human check", async () => {
      await useFlagRecipe();
      forge.addTicket(1, "Add multiply and square", "Two helpers.", "alice");
      const e = engine(featureScript(splitPlan(30)));
      await e.runUntilIdle();
      forge.comment(1, "alice", "/approve-spec");
      await e.runUntilIdle();
      expect((await job("app-1")).state).toBe("awaiting_plan_approval");
      const gate = forge.commentsOn(1).at(-1)!.body;
      expect(gate).toContain("split group 1: size 30 files");
      expect(gate).toContain("Split into 2 change requests");
      forge.comment(1, "alice", "/approve-plan");
      await e.runUntilIdle();
      expect((await job("app-1")).state).toBe("done");
      expect((await job("app-1-a")).state).toBe("in_review");
      expect((await job("app-1-a")).feature_flag).toBe("square");
      expect((await job("app-1-b")).ac_ids).toEqual(["AC-2"]);
    });

    it("asks for the recipe's flag guide before splitting a feature", async () => {
      forge.addTicket(1, "Add multiply and square", "Two helpers.", "alice");
      const e = engine(featureScript());
      await e.runUntilIdle();
      forge.comment(1, "alice", "/approve-spec");
      await e.runUntilIdle();
      const j = await job("app-1");
      expect(j.state).toBe("escalated");
      expect(j.resume_state).toBe("planning");
      expect(j.escalation_reason).toContain("ship behind a feature flag");
      expect(await store.getJob("app-1-a")).toBeUndefined();
    });
  });

  it("reproduces a bug with a failing test, fixes it, and proposes the introducing change request", async () => {
    // History: a good add(), then change request #42 breaks it.
    writeFiles(local, { "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n", "test/add.test.mjs": "// covered by the bug test\n" });
    await git(local, ...ID, "commit", "--quiet", "-am", "Refactor math (#42)");
    await git(local, "push", "--quiet", "origin", "HEAD:main");
    forge.commitToCr.set(await git(local, "rev-parse", "HEAD"), [42]);
    forge.addTicket(1, "add() is broken", "add(2, 3) returns -1", "alice");

    const bugSpec = `---
contract: codeplant/0.1
ticket: "github:acme/app#1"
work_type: bug
intent: add() must return the sum again.
acceptance_criteria:
${ac("AC-1", "add returns their sum")}repro:
  steps: ["call add(2, 3)"]
  expected: "5"
  actual: "-1"
---
`;
    const bugTest = 'import { add } from "../src/math.mjs";\n// AC-1 adds\nconst r = add(2, 3);\nif (r !== 5) throw new Error(`AC-1 add returned ${r}`);\n';
    const fixPlan = `---
contract: codeplant/0.1
approach: Fix add.
steps:
  - id: S1
    description: fix add
    files: ["src/math.mjs"]
    covers: [AC-1]
    tests: [test/add-bug.test.mjs]
size: { files: 1, est_lines: 2 }
---
`;
    const driver = new ScriptedDriver({
      grill: (ctx) => ctx.write(".codeplant/out/spec.md", bugSpec),
      reproduce: (ctx) => {
        ctx.write("test/add-bug.test.mjs", bugTest);
        ctx.write(
          ".codeplant/out/repro.json",
          JSON.stringify({ contract: "codeplant/0.1", mode: "automated", ac: "AC-1", test: { file: "test/add-bug.test.mjs", name: "AC-1 adds", expected_failure: "AC-1 add returned -1" } }),
        );
      },
      plan: (ctx) => ctx.write(".codeplant/out/plan.md", fixPlan),
      implement: (ctx) => {
        ctx.write("src/math.mjs", "export function add(a, b) {\n  return a + b;\n}\n");
        ctx.write(".codeplant/out/implement.json", implementReport([{ ac: "AC-1", file: "test/add-bug.test.mjs", name: "AC-1 adds" }]));
      },
      review: noFindings,
    });
    const e = engine(driver);
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();

    expect(driver.calls).toEqual(["grill", "reproduce", "plan", "implement", "review"]);
    expect((await job()).state).toBe("in_review");
    const proposal = forge.commentsOn(1).find((c) => c.body.includes("defect attribution"));
    expect(proposal?.body).toContain("#42");
    const [attr] = await store.listAttributions("app");
    expect(attr).toMatchObject({ change_request: 42, status: "proposed", kind: "defect" });

    forge.comment(1, "alice", "/attribute #42 test-gap");
    await e.runUntilIdle();
    const [confirmed] = await store.listAttributions("app");
    expect(confirmed).toMatchObject({ change_request: 42, status: "confirmed", cause: "test-gap", confirmed_by: "alice" });
  });

  it("rejects a reproduction test that passes on the current code", async () => {
    const bugSpec = spec(1).replace("work_type: feature", "work_type: bug").replace("---\n", "---\n").replace(
      "acceptance_criteria:",
      'repro:\n  steps: ["x"]\n  expected: "y"\n  actual: "z"\nacceptance_criteria:',
    );
    forge.addTicket(1, "Bug", "broken", "alice");
    const driver = new ScriptedDriver({
      grill: (ctx) => ctx.write(".codeplant/out/spec.md", bugSpec),
      reproduce: (ctx) => {
        ctx.write("test/nothing.test.mjs", "// AC-1 passes anyway\n");
        ctx.write(
          ".codeplant/out/repro.json",
          JSON.stringify({ contract: "codeplant/0.1", mode: "automated", ac: "AC-1", test: { file: "test/nothing.test.mjs", name: "AC-1 x", expected_failure: "boom" } }),
        );
      },
    });
    const e = engine(driver);
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();
    const j = await job();
    expect(j.state).toBe("escalated");
    const rejected = (await events()).filter((ev) => ev.type === "output_rejected");
    expect(JSON.stringify(rejected[0]!.data)).toContain("passes on the current code");
    expect(existsSync(join(j.worktree!, "test/nothing.test.mjs"))).toBe(false);
    expect(readFileSync(join(j.worktree!, "README.md"), "utf8")).toBe("# sample\n");
  });
});
