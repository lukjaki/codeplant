import { rmSync } from "node:fs";
import { join } from "node:path";
import { beforeAll, describe, expect, it } from "vitest";
import { type ImplementReport, type Plan, PlanSchema, type Spec, SpecSchema } from "../src/contract/schemas.js";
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

  async function verifyChange(c: Partial<Case>) {
    await git(local, "checkout", "--quiet", "--force", "-B", `case-${Math.random().toString(36).slice(2)}`, base);
    writeFiles(local, { ...GOOD, ...(c.files ?? {}), ...(c.recipe ? { ".codeplant/recipe.yml": c.recipe } : {}) });
    for (const f of c.remove ?? []) rmSync(join(local, f));
    await git(local, "add", "-A");
    await git(local, ...ID, "commit", "--quiet", "-m", "change");
    const head = await git(local, "rev-parse", "HEAD");
    return runFullVerify({ repo: local, baseSha: base, headSha: head, spec, plan, implement, acIds: ["AC-1"], scratch: join(root, "scratch") });
  }

  it("passes the good change (control)", async () => {
    const r = await verifyChange({});
    expect(r.checks.filter((c) => c.result === "fail" || c.result === "misconfigured")).toEqual([]);
    expect(r.result).toBe("pass");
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
