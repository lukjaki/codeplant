import { describe, expect, it } from "vitest";
import { detectRevert, summarizeBaseline } from "../src/baseline.js";
import { checkGuardrails, checkPlan } from "../src/checks.js";
import { parseCommands } from "../src/commands.js";
import { parseConfig } from "../src/config.js";
import { PlanSchema, ResolveSchema, RoundSchema, SpecSchema } from "../src/contract/schemas.js";
import { parseFrontmatter } from "../src/contract/validate.js";
import { RecipeSchema } from "../src/recipe.js";
import { globToRegExp } from "../src/util/glob.js";
import { normalizeFailure, runVerify, signature } from "../src/verify.js";
import { makeRepo, SAMPLE_REPO, tempDir, writeFiles } from "./helpers.js";

const spec = SpecSchema.parse({
  contract: "codeplant/0.1",
  ticket: "github:acme/app#1",
  work_type: "feature",
  intent: "Multiply numbers.",
  acceptance_criteria: [
    { id: "AC-1", given: "two numbers", when: "multiply is called", then: "it returns the product", verification: "automated-test" },
    { id: "AC-2", given: "a string", when: "multiply is called", then: "it throws", verification: "automated-test" },
  ],
});

const project = parseConfig({
  projects: [{ id: "app", forge: "github", repo: "acme/app", local_path: "/tmp/x", trigger_allowlist: ["a"], approvers: ["a"] }],
}).projects[0]!;

const recipe = RecipeSchema.parse({ contract: "codeplant/0.1", commands: { test: "true" }, protected_paths: ["db/**"] });

describe("contract schemas", () => {
  it("rejects duplicate acceptance criteria and bug specs without repro", () => {
    const bad = SpecSchema.safeParse({
      ...spec,
      work_type: "bug",
      acceptance_criteria: [spec.acceptance_criteria[0], spec.acceptance_criteria[0]],
    });
    expect(bad.success).toBe(false);
    const messages = bad.success ? [] : bad.error.issues.map((i) => i.message);
    expect(messages).toContain("duplicate id AC-1");
    expect(messages).toContain("bug specs require a repro section");
  });

  it("requires a rationale for regression-test criteria and at least one criterion that proves the change", () => {
    const reg = { id: "AC-2", given: "g", when: "w", then: "t", verification: "regression-test" };
    const noWhy = SpecSchema.safeParse({ ...spec, acceptance_criteria: [spec.acceptance_criteria[0], reg] });
    expect(noWhy.success).toBe(false);
    expect(noWhy.success ? [] : noWhy.error.issues.map((i) => i.message).join()).toContain("rationale");
    expect(SpecSchema.safeParse({ ...spec, acceptance_criteria: [spec.acceptance_criteria[0], { ...reg, rationale: "shares code" }] }).success).toBe(true);
    const onlyReg = SpecSchema.safeParse({ ...spec, acceptance_criteria: [{ ...reg, id: "AC-1", rationale: "x" }] });
    expect(onlyReg.success ? [] : onlyReg.error.issues.map((i) => i.message).join()).toContain("prove the change itself");
  });

  it("requires well-formed question ids in rounds", () => {
    const r = RoundSchema.safeParse({ contract: "codeplant/0.1", round: 1, questions: [{ id: "1", title: "t", body: "b", recommended: "r" }] });
    expect(r.success).toBe(false);
  });

  it("parses frontmatter-only markdown", () => {
    expect(parseFrontmatter("---\na: 1\n---").data).toEqual({ a: 1 });
    expect(() => parseFrontmatter("no frontmatter")).toThrow(/frontmatter/);
  });
});

describe("commands", () => {
  it("finds commands at line start, outside code fences", () => {
    const cmds = parseCommands("Looks good.\n/approve-spec\n```\n/abandon\n```\n  /revise make it smaller\nsee /retry inline");
    expect(cmds).toEqual([
      { name: "approve-spec", arg: "" },
      { name: "revise", arg: "make it smaller" },
    ]);
  });
});

describe("plan checks", () => {
  const dir = tempDir();
  writeFiles(dir, { "src/math.mjs": "", "db/schema.sql": "" });
  const plan = (overrides: Record<string, unknown> = {}) =>
    PlanSchema.parse({
      contract: "codeplant/0.1",
      approach: "x",
      steps: [{ id: "S1", description: "d", files: ["src/math.mjs", "+src/new.mjs"], covers: ["AC-1", "AC-2"] }],
      size: { files: 2, est_lines: 20 },
      ...overrides,
    });

  it("accepts a covering plan with no triggers", () => {
    expect(checkPlan(spec, plan(), dir, recipe, project)).toEqual({ errors: [], triggers: [], humanOnly: [] });
  });

  it("reports uncovered criteria, unknown criteria and bad paths as errors", () => {
    const r = checkPlan(
      spec,
      plan({ steps: [{ id: "S1", description: "d", files: ["src/missing.mjs", "+src/math.mjs"], covers: ["AC-1", "AC-9"] }] }),
      dir,
      recipe,
      project,
    );
    expect(r.errors).toEqual([
      "AC-2 is not covered by any plan step",
      "plan references AC-9, which is not in the spec",
      'src/missing.mjs does not exist (prefix new files with "+")',
      "src/math.mjs is marked new (+) but already exists",
    ]);
  });

  it("lists files under .codeplant/ that the plan needs, since only humans may change them", () => {
    const r = checkPlan(
      spec,
      plan({ steps: [{ id: "S1", description: "d", files: ["src/math.mjs", "+.codeplant/recipe.yml"], covers: ["AC-1", "AC-2"] }] }),
      dir,
      recipe,
      project,
    );
    expect(r.humanOnly).toEqual([".codeplant/recipe.yml"]);
  });

  it("applies the size budget to each split group, not to the whole plan", () => {
    const groups = (second: number) => [
      { acs: ["AC-1"], size: { files: 10, est_lines: 300 } },
      { acs: ["AC-2"], depends_on: [0], size: { files: second, est_lines: 300 } },
    ];
    const big = { size: { files: 20, est_lines: 600 } };
    expect(checkPlan(spec, plan({ ...big, split: groups(10) }), dir, recipe, project).triggers).toEqual([]);
    expect(checkPlan(spec, plan({ ...big, split: groups(30) }), dir, recipe, project).triggers).toEqual([
      `split group 1: size 30 files / ~300 lines is over the project budget (${project.limits.max_plan_files} files / ${project.limits.max_plan_lines} lines)`,
    ]);
    expect(checkPlan(spec, plan(big), dir, recipe, project).triggers).toHaveLength(1);
  });

  it("requires each split group's size and a valid flag name", () => {
    const base = { contract: "codeplant/0.1", approach: "x", steps: [{ id: "S1", description: "d", files: ["src/math.mjs"], covers: ["AC-1"] }], size: { files: 1, est_lines: 1 } };
    const r = PlanSchema.safeParse({ ...base, split: [{ acs: ["AC-1"] }, { acs: ["AC-2"] }] });
    expect(r.success).toBe(false);
    expect(JSON.stringify(r.error?.issues)).toContain("each split group needs its own size");
    expect(PlanSchema.safeParse({ ...base, flag: "new checkout" }).success).toBe(false);
    expect(PlanSchema.safeParse({ ...base, flag: "new_checkout-2" }).success).toBe(true);
  });

  it("raises human-review triggers for size, protected paths and assumptions", () => {
    const r = checkPlan(
      spec,
      plan({
        steps: [{ id: "S1", description: "d", files: ["db/schema.sql"], covers: ["AC-1", "AC-2"] }],
        size: { files: 99, est_lines: 5000 },
        assumptions: ["the API is stable"],
      }),
      dir,
      recipe,
      project,
    );
    expect(r.errors).toEqual([]);
    expect(r.triggers).toHaveLength(3);
  });
});

describe("guardrails", () => {
  const plan = PlanSchema.parse({
    contract: "codeplant/0.1",
    approach: "x",
    steps: [{ id: "S1", description: "d", files: ["src/a.ts"], covers: ["AC-1"] }],
    size: { files: 1, est_lines: 1 },
  });
  it("flags config, CI, deleted tests and unplanned protected paths", () => {
    const v = checkGuardrails(
      [
        { status: "M", path: ".codeplant/recipe.yml" },
        { status: "M", path: ".github/workflows/ci.yml" },
        { status: "D", path: "src/a.test.ts" },
        { status: "M", path: "db/migrations/1.sql" },
        { status: "M", path: "src/a.ts" },
      ],
      plan,
      recipe,
    );
    expect(v).toHaveLength(4);
  });

  it("lets a flag removal delete test files, and nothing else", () => {
    const changes = [
      { status: "D", path: "src/a.test.ts" },
      { status: "M", path: ".codeplant/recipe.yml" },
    ];
    expect(checkGuardrails(changes, plan, recipe, { allowDeletedTests: true })).toEqual(["modified codeplant config .codeplant/recipe.yml"]);
  });
});

describe("globs", () => {
  it("matches ** and *", () => {
    expect(globToRegExp("db/**").test("db/a/b.sql")).toBe(true);
    expect(globToRegExp("src/*.ts").test("src/a/b.ts")).toBe(false);
    expect(globToRegExp("**/*.test.ts").test("a.test.ts")).toBe(true);
  });
});

describe("verify", () => {
  it("fails closed when the recipe omits a basic check", async () => {
    const { local } = await makeRepo(tempDir(), {
      ...SAMPLE_REPO,
      ".codeplant/recipe.yml": "contract: codeplant/0.1\ncommands:\n  test: node test/run.mjs\n",
    });
    const report = await runVerify(local);
    expect(report.result).toBe("misconfigured");
    expect(report.checks.map((c) => c.id)).toEqual(["basics.install", "basics.build", "basics.typecheck", "basics.lint", "basics.format_check"]);
  });

  it("passes on a healthy repo and fails with a stable signature on a broken one", async () => {
    const { local } = await makeRepo(tempDir(), SAMPLE_REPO);
    expect((await runVerify(local)).result).toBe("pass");
    writeFiles(local, { "src/math.mjs": "export function add(a, b) { return a - b; }\n" });
    const a = await runVerify(local);
    const b = await runVerify(local);
    expect(a.result).toBe("fail");
    expect(a.signature).toBe(b.signature);
  });

  it("normalizes volatile output", () => {
    expect(normalizeFailure("failed in 120ms at line 42")).toBe(normalizeFailure("failed in 98ms at line 43"));
    // Seen in the pilot: temp directories and worker interleaving differ on every run.
    const runA = "JSON report written to /var/folders/ck/x/T/test-select-AbG7XTd/result.json\n× AC-12 fails\nworker 2 done";
    const runB = "worker 1 done\n× AC-12 fails\nJSON report written to /var/folders/ck/x/T/test-select-q9Lm2Pz/result.json";
    expect(signature("holdout.AC-1", runA)).toBe(signature("holdout.AC-1", runB));
    expect(signature("holdout.AC-1", runA)).not.toBe(signature("holdout.AC-1", runA.replace("AC-12 fails", "AC-12 throws TypeError")));
    // Relative paths are what identifies a failing test, so they are kept.
    expect(normalizeFailure("FAIL test/a.test.ts")).not.toBe(normalizeFailure("FAIL test/b.test.ts"));
    expect(signature("x", "a")).not.toBe(signature("y", "a"));
  });
});

describe("baseline", () => {
  it("detects GitHub reverts and computes revert rates per group", () => {
    expect(detectRevert('Revert "Add thing"', "Reverts acme/app#12")).toEqual({ isRevert: true, revertsNumber: 12 });
    expect(detectRevert("Add thing", "")).toEqual({ isRevert: false, revertsNumber: null });
    const row = (number: number, extra: Partial<Parameters<typeof summarizeBaseline>[0][number]> = {}) => ({
      project_id: "app",
      number,
      title: "t",
      author: "a",
      merged_at: "2026-12-01",
      head_ref: "feature",
      is_factory: false,
      is_revert: false,
      reverts_number: null,
      ...extra,
    });
    const s = summarizeBaseline([row(1), row(2), row(3, { is_revert: true, reverts_number: 1 }), row(4, { is_factory: true, head_ref: "codeplant/9" })]);
    expect(s).toEqual([
      { group: "human", merged: 2, reverted: 1, revertRate: 0.5 },
      { group: "factory", merged: 1, reverted: 0, revertRate: 0 },
    ]);
  });
});

describe("claude-code driver", async () => {
  const { ClaudeCodeDriver } = await import("../src/drivers/claude-code.js");
  const base = { workspace: "/w", timeoutMs: 1000, logPath: "/l" };
  it("restricts read-only stations and points the agent at the brief", () => {
    const args = new ClaudeCodeDriver({ model: "m" }).buildArgs({ ...base, station: "plan", readOnly: true, budgetUsd: 2 });
    expect(args[0]).toBe("-p");
    expect(args[1]).toContain(".codeplant/in/brief.md");
    expect(args).toEqual(expect.arrayContaining(["--permission-mode", "default", "--model", "m", "--max-budget-usd", "2"]));
    expect(args.at(-1)).toBe("Read,Glob,Grep,Write");
  });
  it("lets Implement edit and use the configured tools", () => {
    const args = new ClaudeCodeDriver({ implementAllowedTools: ["Read", "Edit", "Bash(pnpm test:*)"] }).buildArgs({
      ...base,
      station: "implement",
      readOnly: false,
    });
    expect(args).toEqual(expect.arrayContaining(["--permission-mode", "acceptEdits"]));
    expect(args.at(-1)).toBe("Read,Edit,Bash(pnpm test:*)");
  });
});

describe("ResolveSchema", () => {
  it("AC-12 resolve schema accepts valid objects and rejects missing or mistyped fields", () => {
    expect(ResolveSchema.safeParse({ contract: "codeplant/0.1", resolved: true, notes: "kept both" }).success).toBe(true);
    expect(ResolveSchema.safeParse({ contract: "codeplant/0.1", resolved: false, notes: "" }).success).toBe(true);
    for (const bad of [
      { resolved: true, notes: "" },
      { contract: "codeplant/9.9", resolved: true, notes: "" },
      { contract: "codeplant/0.1", notes: "" },
      { contract: "codeplant/0.1", resolved: "yes", notes: "" },
      { contract: "codeplant/0.1", resolved: true },
      { contract: "codeplant/0.1", resolved: true, notes: 3 },
    ]) {
      expect(ResolveSchema.safeParse(bad).success).toBe(false);
    }
  });
});
