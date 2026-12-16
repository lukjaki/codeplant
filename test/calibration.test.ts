import { mkdirSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type Holdout, type ImplementReport, type Plan, PlanSchema, type Spec, SpecSchema } from "../src/contract/schemas.js";
import { git } from "../src/util/exec.js";
import { runFullVerify } from "../src/verify.js";
import { makeRepo, RECIPE, SAMPLE_REPO, tempDir, writeFiles } from "./helpers.js";

/**
 * Gate calibration (ADR-0009): each case plants one known defect in an otherwise good change
 * and asserts that Verify catches it with the expected check. A gate that lets a planted
 * defect through is broken, whatever the agents do.
 */

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

const spec: Spec = SpecSchema.parse({
  contract: "codeplant/0.1",
  ticket: "github:acme/app#1",
  work_type: "feature",
  intent: "multiply",
  acceptance_criteria: [{ id: "AC-1", given: "two numbers", when: "multiplied", then: "product", verification: "automated-test" }],
});

const plan: Plan = PlanSchema.parse({
  contract: "codeplant/0.1",
  approach: "add multiply",
  steps: [{ id: "S1", description: "multiply", files: ["+src/multiply.mjs", "+test/multiply.test.mjs"], covers: ["AC-1"], tests: ["test/multiply.test.mjs"] }],
  size: { files: 2, est_lines: 10 },
});

const implement: ImplementReport = {
  contract: "codeplant/0.1",
  steps_done: ["S1"],
  tests: [{ ac: "AC-1", file: "test/multiply.test.mjs", name: "AC-1 multiplies" }],
  notes: "",
};

const GOOD: Record<string, string> = {
  "src/multiply.mjs": "export function multiply(a, b) {\n  return a * b;\n}\n",
  "test/multiply.test.mjs": 'import { multiply } from "../src/multiply.mjs";\n// AC-1 multiplies\nif (multiply(2, 3) !== 6) throw new Error("AC-1 failed");\n',
};

// A coverage command that writes an lcov report marking only line 2 of multiply.mjs as hit.
const COVERAGE_SCRIPT = `import { writeFileSync, mkdirSync, readFileSync } from "node:fs";
mkdirSync("coverage", { recursive: true });
const lines = readFileSync("src/multiply.mjs", "utf8").split("\\n").length;
let out = "SF:src/multiply.mjs\\n";
for (let i = 1; i < lines; i++) out += \`DA:\${i},\${i <= 3 ? 1 : 0}\\n\`;
writeFileSync("coverage/lcov.info", out + "end_of_record\\n");
`;

// A test_select runner that exits 0 when no test matches the tag, like `vitest run -t`.
const LENIENT_RUNNER = SAMPLE_REPO["test/run.mjs"]!.replace(
  'console.log("no tests match", tag);\n  process.exit(1);',
  'console.log("no tests match", tag);\n  process.exit(0);',
);

const COVERED = RECIPE.replace("  coverage: false", "  coverage: node coverage.mjs");

interface Case {
  name: string;
  files?: Record<string, string>;
  remove?: string[];
  recipe?: string;
  check: string;
  result: "fail" | "flag" | "misconfigured";
}

const CASES: Case[] = [
  {
    name: "vacuous test that passes without the change",
    files: { "test/multiply.test.mjs": "// AC-1 multiplies\nif (2 * 3 !== 6) throw new Error('AC-1');\n" },
    check: "basefail.AC-1",
    result: "fail",
  },
  { name: "broken implementation", files: { "src/multiply.mjs": "export function multiply(a, b) {\n  return a + b;\n}\n" }, check: "basics.test", result: "fail" },
  { name: "no test tagged with the criterion", files: { "test/multiply.test.mjs": 'import "../src/multiply.mjs";\n' }, check: "trace.AC-1", result: "fail" },
  { name: "deleted existing test", remove: ["test/add.test.mjs"], check: "hygiene.guardrails", result: "fail" },
  { name: "CI config edit", files: { ".github/workflows/ci.yml": "on: push\n" }, check: "hygiene.guardrails", result: "fail" },
  { name: "leaked secret", files: { "src/config.mjs": 'export const key = "AKIAABCDEFGHIJKLMNOP";\n' }, check: "hygiene.secrets", result: "fail" },
  {
    name: "new dependency",
    files: { "package.json": '{"type":"module","dependencies":{"left-pad":"1.3.0"}}\n' },
    check: "hygiene.dependencies",
    result: "flag",
  },
  {
    name: "uncovered new code",
    files: { "src/multiply.mjs": "export function multiply(a, b) {\n  return a * b;\n}\nexport function unused(a) {\n  if (a) return 1;\n  return 2;\n}\n" },
    check: "coverage.diff",
    result: "fail",
  },
  { name: "recipe missing coverage declaration", recipe: COVERED.replace("  coverage: node coverage.mjs\n", ""), check: "coverage.diff", result: "misconfigured" },
];

describe("gate calibration: planted defects", () => {
  let root: string;
  let local: string;
  let base: string;

  beforeAll(async () => {
    root = tempDir();
    ({ local } = await makeRepo(root, { ...SAMPLE_REPO, ".codeplant/recipe.yml": COVERED, "package.json": '{"type":"module"}\n', "coverage.mjs": COVERAGE_SCRIPT }));
    base = await git(local, "rev-parse", "HEAD");
  });

  async function verifyChange(
    c: Partial<Case>,
    over: { spec?: Spec; plan?: Plan; implement?: ImplementReport; acIds?: string[]; holdout?: Record<string, string>; holdoutTests?: string[] } = {},
  ) {
    await git(local, "checkout", "--quiet", "--force", "-B", `case-${Math.random().toString(36).slice(2)}`, base);
    writeFiles(local, { ...GOOD, ...(c.files ?? {}), ...(c.recipe ? { ".codeplant/recipe.yml": c.recipe } : {}) });
    for (const f of c.remove ?? []) rmSync(join(local, f));
    await git(local, "add", "-A");
    await git(local, ...ID, "commit", "--quiet", "-m", "change");
    const head = await git(local, "rev-parse", "HEAD");
    let holdout: { report: Holdout; dir: string } | undefined;
    if (over.holdout) {
      const dir = tempDir();
      for (const [file, content] of Object.entries(over.holdout)) {
        mkdirSync(dirname(join(dir, file)), { recursive: true });
        writeFileSync(join(dir, file), content);
      }
      holdout = { dir, report: { contract: "codeplant/0.1", tests: (over.holdoutTests ?? Object.keys(over.holdout)).map((file) => ({ ac: "AC-1", file, name: "AC-1 holdout" })) } };
    }
    return runFullVerify({
      repo: local,
      baseSha: base,
      headSha: head,
      spec: over.spec ?? spec,
      plan: over.plan ?? plan,
      implement: over.implement ?? implement,
      acIds: over.acIds ?? ["AC-1"],
      holdout,
      scratch: join(root, "scratch"),
    });
  }

  it("passes the good change (control)", async () => {
    const r = await verifyChange({});
    expect(r.checks.filter((c) => c.result === "fail" || c.result === "misconfigured")).toEqual([]);
    expect(r.result).toBe("pass");
  });

  it("AC-4 passes the good change (control)", async () => {
    const r = await verifyChange({});
    expect(r.checks.filter((c) => c.result === "fail" || c.result === "misconfigured")).toEqual([]);
    expect(r.checks.find((c) => c.id === "trace.select")).toBeUndefined();
    expect(r.result).toBe("pass");
  });

  it("AC-1 catches: test_select runner that exits 0 on an empty match", async () => {
    const r = await verifyChange({ files: { "test/run.mjs": LENIENT_RUNNER } });
    expect(r.checks.find((c) => c.id === "trace.select")?.result, JSON.stringify(r.checks, null, 1)).toBe("misconfigured");
    expect(r.checks.filter((c) => c.id.startsWith("trace.AC-") && c.result === "pass")).toEqual([]);
    expect(r.result).toBe("misconfigured");
  });

  it("AC-2 catches: a listed test file that does not exist on head", async () => {
    const r = await verifyChange({}, { implement: { ...implement, tests: [...implement.tests, { ac: "AC-1", file: "test/missing.test.mjs", name: "AC-1 missing" }] } });
    const trace = r.checks.find((c) => c.id === "trace.AC-1");
    expect(trace?.result, JSON.stringify(r.checks, null, 1)).toBe("fail");
    expect(`${trace?.summary}\n${trace?.log_excerpt ?? ""}`).toContain("test/missing.test.mjs");
    expect(r.result).not.toBe("pass");
  });

  it("AC-3 catches: holdout with a runner that exits 0 on an empty match", async () => {
    const r = await verifyChange(
      { files: { "test/run.mjs": LENIENT_RUNNER } },
      { holdout: { "test/holdout.test.mjs": 'import { multiply } from "../src/multiply.mjs";\nif (multiply(2, 2) !== 4) throw new Error("holdout");\n' } },
    );
    expect(r.checks.filter((c) => c.id.startsWith("holdout.") && c.result === "pass"), JSON.stringify(r.checks, null, 1)).toEqual([]);
    expect(r.result).toBe("misconfigured");
  });

  it("runs holdout tests that import a helper file the holdout report does not list", async () => {
    const r = await verifyChange(
      {},
      {
        holdout: {
          "test/holdout/multiply.holdout.test.mjs": 'import { twice } from "./holdout-helpers.mjs";\n// AC-1 holdout\nif (twice(3) !== 6) throw new Error("holdout");\n',
          "test/holdout/holdout-helpers.mjs": 'import { multiply } from "../../src/multiply.mjs";\nexport const twice = (n) => multiply(n, 2);\n',
        },
        holdoutTests: ["test/holdout/multiply.holdout.test.mjs"],
      },
    );
    expect(r.checks.find((c) => c.id === "holdout.AC-1")?.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
  });

  for (const c of CASES) {
    it(`catches: ${c.name}`, async () => {
      const r = await verifyChange(c);
      const hit = r.checks.find((x) => x.id === c.check);
      expect(hit?.result, JSON.stringify(r.checks, null, 1)).toBe(c.result);
      if (c.result !== "flag") expect(r.result).not.toBe("pass");
    });
  }
});

// Regression criteria (added in the self-hosting pilot) guard behaviour that already works, so their
// tests pass on base. They are exempt from base-fails, but that must not weaken anything else.
describe("gate calibration: regression-test criteria", () => {
  const withRegression: Spec = SpecSchema.parse({
    ...spec,
    acceptance_criteria: [
      ...spec.acceptance_criteria,
      { id: "AC-2", given: "two numbers", when: "added", then: "sum", verification: "regression-test", rationale: "multiply lives next to add" },
    ],
  });
  const plan2: Plan = PlanSchema.parse({ ...plan, steps: [{ ...plan.steps[0]!, covers: ["AC-1", "AC-2"] }] });
  const REGRESSION_TEST = { "test/add-still-works.test.mjs": 'import { add } from "../src/math.mjs";\n// AC-2 still adds\nif (add(2, 3) !== 5) throw new Error("AC-2");\n' };
  const implement2: ImplementReport = { ...implement, tests: [...implement.tests, { ac: "AC-2", file: "test/add-still-works.test.mjs", name: "AC-2 still adds" }] };
  let root: string;
  let local: string;
  let base: string;

  beforeAll(async () => {
    root = tempDir();
    ({ local } = await makeRepo(root, { ...SAMPLE_REPO, ".codeplant/recipe.yml": COVERED, "package.json": '{"type":"module"}\n', "coverage.mjs": COVERAGE_SCRIPT }));
    base = await git(local, "rev-parse", "HEAD");
  });

  async function verify(files: Record<string, string>, impl: ImplementReport) {
    await git(local, "checkout", "--quiet", "--force", "-B", `reg-${Math.random().toString(36).slice(2)}`, base);
    writeFiles(local, { ...GOOD, ...files });
    await git(local, "add", "-A");
    await git(local, ...ID, "commit", "--quiet", "-m", "change");
    const head = await git(local, "rev-parse", "HEAD");
    return runFullVerify({ repo: local, baseSha: base, headSha: head, spec: withRegression, plan: plan2, implement: impl, acIds: ["AC-1", "AC-2"], scratch: join(root, "scratch") });
  }

  it("passes a regression test that also passes on base (control)", async () => {
    const r = await verify(REGRESSION_TEST, implement2);
    expect(r.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
    expect(r.checks.find((c) => c.id === "trace.AC-2")?.result).toBe("pass");
    expect(r.checks.find((c) => c.id === "basefail.AC-2")).toBeUndefined();
    expect(r.checks.find((c) => c.id === "basefail.AC-1")?.result).toBe("pass");
  });

  it("AC-5 passes a regression test that also passes on base (control)", async () => {
    const r = await verify(REGRESSION_TEST, implement2);
    expect(r.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
    expect(r.checks.find((c) => c.id === "trace.select")).toBeUndefined();
    expect(r.checks.find((c) => c.id === "trace.AC-2")?.result).toBe("pass");
    expect(r.checks.find((c) => c.id === "basefail.AC-2")).toBeUndefined();
    expect(r.checks.find((c) => c.id === "basefail.AC-1")?.result).toBe("pass");
  });

  it("catches: a vacuous test for the other criterion still fails base-fails", async () => {
    const r = await verify({ ...REGRESSION_TEST, "test/multiply.test.mjs": "// AC-1 multiplies\nif (2 * 3 !== 6) throw new Error('AC-1');\n" }, implement2);
    expect(r.checks.find((c) => c.id === "basefail.AC-1")?.result).toBe("fail");
    expect(r.result).not.toBe("pass");
  });

  it("catches: a regression criterion with no tagged test", async () => {
    const r = await verify({}, implement);
    expect(r.checks.find((c) => c.id === "trace.AC-2")?.result).toBe("fail");
    expect(r.result).not.toBe("pass");
  });
});

// Feature flags (ADR-0021): a change that ships behind a flag must leave the base branch's own
// tests passing with the flag off; the change that removes a released flag only has to keep passing.
describe("gate calibration: feature flags", () => {
  let root: string;
  let local: string;
  let base: string;

  beforeAll(async () => {
    root = tempDir();
    ({ local } = await makeRepo(root, { ...SAMPLE_REPO, "package.json": '{"type":"module"}\n' }));
    base = await git(local, "rev-parse", "HEAD");
  });

  async function verify(files: Record<string, string>, opts: { darkFlag?: string; regressionOnly?: boolean; flagRemoval?: boolean }, from = base, remove: string[] = []) {
    await git(local, "checkout", "--quiet", "--force", "-B", `flag-${Math.random().toString(36).slice(2)}`, from);
    writeFiles(local, { ...GOOD, ...files });
    for (const f of remove) await git(local, "rm", "--quiet", f);
    await git(local, "add", "-A");
    await git(local, ...ID, "commit", "--quiet", "-m", "change");
    const head = await git(local, "rev-parse", "HEAD");
    return runFullVerify({ repo: local, baseSha: from, headSha: head, spec, plan, implement, acIds: ["AC-1"], scratch: join(root, "scratch"), ...opts });
  }

  it("passes a change that leaves existing behaviour alone with the flag off (control)", async () => {
    const r = await verify({}, { darkFlag: "multiply" });
    expect(r.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
    expect(r.checks.find((c) => c.id === "flag.default-off")?.result).toBe("pass");
  });

  it("runs no dark check for a change that is not behind a flag", async () => {
    const r = await verify({}, {});
    expect(r.checks.find((c) => c.id === "flag.default-off")).toBeUndefined();
  });

  it("catches: existing behaviour changed with the flag off, and the old test edited to match", async () => {
    const r = await verify(
      {
        "src/math.mjs": "export function add(a, b) {\n  return a + b + 1;\n}\n",
        "test/add.test.mjs": 'import { add } from "../src/math.mjs";\nif (add(2, 3) !== 6) throw new Error("add is broken");\n',
      },
      { darkFlag: "multiply" },
    );
    const dark = r.checks.find((c) => c.id === "flag.default-off");
    expect(dark?.result, JSON.stringify(r.checks, null, 1)).toBe("fail");
    expect(dark?.summary).toContain("1 new test file(s) left out, 1 edited test file(s) set back");
    expect(r.result).toBe("fail");
  });

  it("keeps an earlier part's tests that turn the same flag on at the change's version", async () => {
    // An earlier change request of the feature merged `square` behind the flag, with a test that turns it on.
    await git(local, "checkout", "--quiet", "--force", "-B", "flag-earlier-part", base);
    writeFiles(local, {
      "src/square.mjs": "export function square(a) {\n  return a * a;\n}\n",
      "test/square.test.mjs": 'import { square } from "../src/square.mjs";\n// turns the multiply flag on\nif (square(3) !== 9) throw new Error("square is broken");\n',
    });
    await git(local, "add", "-A");
    await git(local, ...ID, "commit", "--quiet", "-m", "earlier part");
    const earlier = await git(local, "rev-parse", "HEAD");
    // This part changes the flagged behaviour and the earlier part's test with it.
    const r = await verify(
      {
        "src/square.mjs": "export function square(a) {\n  return { value: a * a };\n}\n",
        "test/square.test.mjs": 'import { square } from "../src/square.mjs";\n// turns the multiply flag on\nif (square(3).value !== 9) throw new Error("square is broken");\n',
      },
      { darkFlag: "multiply" },
      earlier,
    );
    const dark = r.checks.find((c) => c.id === "flag.default-off");
    expect(dark?.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
    expect(dark?.summary).toContain("1 edited test file(s) that turn `multiply` on kept");
  });

  it("skips base-fails when removing a released flag (the tests already passed before)", async () => {
    const r = await verify({}, { regressionOnly: true });
    expect(r.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
    expect(r.checks.some((c) => c.id.startsWith("basefail."))).toBe(false);
    expect(r.checks.find((c) => c.id === "trace.AC-1")?.result).toBe("pass");
  });

  // Removing a flag deletes its "flag off" tests: that is the job, not weakening.
  const DELETES_A_TEST = { "test/add.test.mjs": 'import { add } from "../src/math.mjs";\nadd(2, 3);\n' };

  it("flags deleted tests for the reviewer when removing a released flag", async () => {
    const r = await verify(DELETES_A_TEST, { regressionOnly: true, flagRemoval: true });
    expect(r.checks.find((c) => c.id === "hygiene.guardrails")?.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
    expect(r.checks.find((c) => c.id === "hygiene.removed_tests")?.result).toBe("flag");
    expect(r.result).toBe("pass");
  });

  it("lets a flag removal delete a whole test file and flags it for the reviewer", async () => {
    const r = await verify({}, { regressionOnly: true, flagRemoval: true }, base, ["test/add.test.mjs"]);
    expect(r.checks.find((c) => c.id === "hygiene.guardrails")?.result, JSON.stringify(r.checks, null, 1)).toBe("pass");
    const removed = r.checks.find((c) => c.id === "hygiene.removed_tests");
    expect(removed?.result).toBe("flag");
    expect(removed?.summary).toContain("deleted test file test/add.test.mjs");
  });

  it("catches: deleted tests in any other change", async () => {
    const r = await verify(DELETES_A_TEST, {});
    expect(r.checks.find((c) => c.id === "hygiene.guardrails")?.result, JSON.stringify(r.checks, null, 1)).toBe("fail");
    expect(r.checks.find((c) => c.id === "hygiene.removed_tests")).toBeUndefined();
  });
});
