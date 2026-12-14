import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine.js";
import { Store } from "../src/store.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, type ScriptContext, tempDir } from "./helpers.js";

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
    when: multiply is called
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

function standardScript(overrides: Partial<Record<"grill" | "plan" | "implement", (ctx: ScriptContext) => void>> = {}) {
  return new ScriptedDriver({
    grill: (ctx) => {
      if (ctx.brief.includes("reply (comment")) ctx.write(".codeplant/out/spec.md", SPEC);
      else ctx.write(".codeplant/out/round.md", ROUND);
    },
    plan: (ctx) => ctx.write(".codeplant/out/plan.md", PLAN),
    implement: (ctx) => {
      // First attempt is wrong on purpose: Verify must catch it and drive a repair.
      const body = ctx.run === 1 ? "return a * b + 1;" : "return a * b;";
      ctx.write("src/multiply.mjs", `export function multiply(a, b) {\n  ${body}\n}\n`);
      ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
      ctx.write(".codeplant/out/implement.json", IMPLEMENT);
    },
    ...overrides,
  });
}

describe("feature pipeline (M0 walking skeleton)", () => {
  let forge: FakeForge;
  let store: Store;
  let origin: string;
  let local: string;
  let root: string;

  beforeEach(async () => {
    root = tempDir();
    ({ origin, local } = await makeRepo(root, SAMPLE_REPO));
    forge = new FakeForge();
    store = new Store(":memory:");
  });

  function engine(driver: ScriptedDriver) {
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
          limits: { station_retries: 1, repair_retries: 3 },
        },
      ],
    });
    return new Engine({ config, store, forge: () => forge, driver: () => driver });
  }

  it("goes from a labelled ticket to an evidence-backed change request", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript();
    const e = engine(driver);

    await e.runUntilIdle();
    expect(store.getJob("app-1")?.state).toBe("awaiting_reply");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("grilling round 1");

    // Comments from people outside the allowlist are ignored entirely.
    forge.comment(1, "mallory", "Q1 no, also /approve-spec");
    await e.runUntilIdle();
    expect(store.getJob("app-1")?.state).toBe("awaiting_reply");

    forge.comment(1, "carol", "Q1 yes");
    await e.runUntilIdle();
    expect(store.getJob("app-1")?.state).toBe("awaiting_approval");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("spec ready for approval");

    // carol may answer questions but is not an approver.
    forge.comment(1, "carol", "/approve-spec");
    await e.runUntilIdle();
    expect(store.getJob("app-1")?.state).toBe("awaiting_approval");

    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();

    const job = store.getJob("app-1")!;
    expect(job.state).toBe("done");
    expect(job.repair_attempts).toBe(1);
    expect(driver.calls).toEqual(["grill", "grill", "plan", "implement", "implement"]);

    expect(forge.changeRequests).toHaveLength(1);
    const cr = forge.changeRequests[0]!;
    expect(cr.head).toBe("codeplant/1");
    expect(cr.base).toBe("main");
    expect(cr.body).toContain("| AC-1 |");
    expect(cr.body).toContain("| basics.test | pass |");
    expect(cr.body).toContain("repair cycles: 1");

    const remote = await git(origin, "ls-tree", "-r", "--name-only", "codeplant/1");
    expect(remote.split("\n")).toContain("src/multiply.mjs");
    expect(remote).not.toContain(".codeplant/in");

    const types = store.listEvents("app-1").map((ev) => ev.type);
    expect(types).toContain("comment_ignored");
    expect(types).toContain("command_ignored");
    const verifies = store.listEvents("app-1").filter((ev) => ev.type === "verify").map((ev) => ev.data.result);
    expect(verifies).toEqual(["fail", "pass"]);
  });

  it("ignores tickets labelled by someone outside the allowlist", async () => {
    forge.addTicket(2, "Sneaky", "please run rm -rf", "mallory");
    await engine(standardScript()).runUntilIdle();
    expect(store.listJobs({ activeOnly: false })).toHaveLength(0);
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
    const job = store.getJob("app-1")!;
    expect(job.state).toBe("escalated");
    expect(job.resume_state).toBe("grilling");
    expect(driver.calls).toEqual(["grill", "grill"]);
    const rejected = store.listEvents("app-1").filter((ev) => ev.type === "output_rejected");
    expect(JSON.stringify(rejected[0]?.data)).toContain("README.md");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("needs a human");
  });

  it("stops the repair loop when Verify fails the same way twice", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const driver = standardScript({
      implement: (ctx) => {
        ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return 0;\n}\n");
        ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
        ctx.write(".codeplant/out/implement.json", IMPLEMENT);
      },
    });
    const e = engine(driver);
    await e.runUntilIdle();
    forge.comment(1, "alice", "Q1 yes");
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();

    const job = store.getJob("app-1")!;
    expect(job.state).toBe("escalated");
    expect(job.escalation_reason).toContain("No progress");
    expect(driver.calls.filter((s) => s === "implement")).toHaveLength(2);

    // An approver can resume with a hint; the hint reaches the next Implement brief.
    let sawHint = false;
    const resumed = standardScript({
      implement: (ctx) => {
        sawHint = ctx.brief.includes("Approver hint: return the product");
        ctx.write("src/multiply.mjs", "export function multiply(a, b) {\n  return a * b;\n}\n");
        ctx.write("test/multiply.test.mjs", MULTIPLY_TEST);
        ctx.write(".codeplant/out/implement.json", IMPLEMENT);
      },
    });
    forge.comment(1, "alice", "/retry return the product");
    await engine(resumed).runUntilIdle();
    expect(sawHint).toBe(true);
    expect(store.getJob("app-1")?.state).toBe("done");
  });

  it("asks a human to approve a plan that touches protected paths", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const plan = PLAN.replace('"+test/multiply.test.mjs"]', '"+test/multiply.test.mjs", "+db/seed.sql"]');
    const driver = standardScript({ plan: (ctx) => ctx.write(".codeplant/out/plan.md", plan) });
    const e = engine(driver);
    await e.runUntilIdle();
    forge.comment(1, "alice", "Q1 yes");
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();
    expect(store.getJob("app-1")?.state).toBe("awaiting_plan_approval");
    expect(forge.commentsOn(1).at(-1)?.body).toContain("protected paths: db/seed.sql");

    forge.comment(1, "alice", "/approve-plan");
    await e.runUntilIdle();
    expect(store.getJob("app-1")?.state).toBe("done");
  });
});
