import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { type ImplementReport, type Plan, PlanSchema, type Spec, SpecSchema } from "../src/contract/schemas.js";
import { git } from "../src/util/exec.js";
import { runFullVerify } from "../src/verify.js";
import { makeRepo, SAMPLE_REPO, tempDir, writeFiles } from "./helpers.js";

// Reproduces codeplant#12: a test_select runner that exits 0 when no test matches the tag
// (like `vitest run -t`) lets trace.AC-n pass with no test behind the criterion.

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

const LENIENT_RUNNER = SAMPLE_REPO["test/run.mjs"]!.replace(
  'console.log("no tests match", tag);\n  process.exit(1);',
  'console.log("no tests match", tag);\n  process.exit(0);',
);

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

describe("verify: test_select runner that exits 0 on an empty match", () => {
  it("AC-1 reports trace.select as misconfigured and never passes trace.AC-n", async () => {
    expect(LENIENT_RUNNER).toContain("process.exit(0);\n}");
    const root = tempDir();
    const { local } = await makeRepo(root, { ...SAMPLE_REPO, "test/run.mjs": LENIENT_RUNNER, "package.json": '{"type":"module"}\n' });
    const base = await git(local, "rev-parse", "HEAD");
    // The Implement report lists a test for AC-1, but no test contains the tag "AC-1".
    writeFiles(local, {
      "src/multiply.mjs": "export function multiply(a, b) {\n  return a * b;\n}\n",
      "test/multiply.test.mjs": 'import { multiply } from "../src/multiply.mjs";\nif (multiply(2, 3) !== 6) throw new Error("multiply failed");\n',
    });
    await git(local, "add", "-A");
    await git(local, ...ID, "commit", "--quiet", "-m", "change");
    const head = await git(local, "rev-parse", "HEAD");

    const r = await runFullVerify({ repo: local, baseSha: base, headSha: head, spec, plan, implement, acIds: ["AC-1"], scratch: join(root, "scratch") });

    const checks = r.checks.map((c) => `${c.id}=${c.result}`);
    expect(checks.filter((c) => c.startsWith("trace.AC-")), "trace.AC-n passed with no test behind it").not.toContain("trace.AC-1=pass");
    expect(checks).toContain("trace.select=misconfigured");
    expect(r.result).toBe("misconfigured");
  });
});
