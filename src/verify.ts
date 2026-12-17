import { createHash, randomBytes } from "node:crypto";
import { cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import { checkGuardrails } from "./checks.js";
import {
  CONTRACT,
  type Holdout,
  type ImplementReport,
  type Plan,
  type Spec,
  type VerifyCheck,
  type VerifyReport,
} from "./contract/schemas.js";
import { addedLines, diffCoverage, TEST_FILE, diffLines, findSecrets, findSuspicious, newDependencies, parseLcov, weakenedTests } from "./diff.js";
import { BASIC_CHECKS, loadRecipe, type Recipe } from "./recipe.js";
import { exec, type ExecResult, git, tail } from "./util/exec.js";

/** Runs a recipe command in a directory: on the host, or inside the job's container (M3). */
export type ShellRun = (command: string, cwd: string, timeoutMs: number, network?: "none" | "egress" | "full") => Promise<ExecResult>;

export const hostShellRun: ShellRun = (command, cwd, timeoutMs) =>
  exec(command, [], { cwd, shell: true, timeoutMs, env: { ...process.env, CI: "1" } });

/**
 * Strip volatile details so repeated failures compare equal: timings, counts, hex ids, absolute
 * paths (temp and scratch directories differ per run) and line order (parallel test workers
 * interleave their output differently each time).
 */
export function normalizeFailure(text: string): string {
  const lines = text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/(^|[\s'"(=:])(\/[^\s'"():]+)/gm, "$1<path>")
    .replace(/\b[0-9a-f]{7,40}\b/gi, "<hash>")
    .replace(/\d+(\.\d+)?\s*(ms|s|sec|seconds|m)\b/g, "<time>")
    .replace(/\d+/g, "#")
    .replace(/[ \t]+/g, " ")
    .split("\n")
    .map((l) => l.trim())
    .filter(Boolean);
  return [...new Set(lines)].sort().join("\n");
}

export function signature(checkId: string, output: string): string {
  return createHash("sha1").update(`${checkId}\n${normalizeFailure(output)}`).digest("hex").slice(0, 16);
}

function failCheck(id: string, summary: string, output: string, command?: string, durationMs?: number): VerifyCheck {
  const excerpt = tail(output.trim(), 80);
  return { id, result: "fail", summary, command, durationMs, log_excerpt: excerpt, signature: signature(id, excerpt || summary) };
}

function report(checks: VerifyCheck[]): VerifyReport {
  const misconfigured = checks.some((c) => c.result === "misconfigured");
  const failed = checks.find((c) => c.result === "fail");
  return {
    contract: CONTRACT,
    result: misconfigured ? "misconfigured" : failed ? "fail" : "pass",
    checks,
    signature: failed?.signature,
  };
}

/** Recipe keys a gate needs but the recipe does not declare (fail closed). */
export function missingRecipeKeys(recipe: Recipe, needs: { testSelect: boolean; e2e: boolean }): VerifyCheck[] {
  const missing: VerifyCheck[] = BASIC_CHECKS.filter((c) => recipe.commands[c] === undefined).map((c) => ({
    id: `basics.${c}`,
    result: "misconfigured",
    summary: `recipe does not declare commands.${c}${c === "test" ? "" : " (set it to false if the repo has no such step)"}`,
  }));
  if (recipe.commands.coverage === undefined) {
    missing.push({ id: "coverage.diff", result: "misconfigured", summary: "recipe does not declare commands.coverage (set it to false to opt out explicitly)" });
  }
  if (needs.testSelect && !recipe.commands.test_select) {
    missing.push({ id: "trace", result: "misconfigured", summary: "spec has automated acceptance criteria but the recipe has no commands.test_select" });
  }
  if (needs.e2e && !recipe.commands.e2e) {
    missing.push({ id: "trace", result: "misconfigured", summary: "spec has e2e acceptance criteria but the recipe has no commands.e2e" });
  }
  return missing;
}

/** Called before each Verify check that runs a command, with the check id (flag `factory_activity`). */
export type OnCheck = (id: string) => Promise<void>;

/** Basic checks, cheapest first; stops at the first failure. */
export async function runBasics(dir: string, recipe: Recipe, run: ShellRun, onCheck?: OnCheck): Promise<VerifyCheck[]> {
  const checks: VerifyCheck[] = [];
  for (const id of BASIC_CHECKS) {
    const command = recipe.commands[id];
    if (command === false || command === undefined) {
      checks.push({ id: `basics.${id}`, result: "skipped", summary: "declared as not applicable in the recipe" });
      continue;
    }
    await onCheck?.(`basics.${id}`);
    const r = await run(command, dir, recipe.timeouts.command_seconds * 1000, id === "install" ? "egress" : "none");
    if (r.code === 0 && !r.timedOut) {
      checks.push({ id: `basics.${id}`, result: "pass", summary: "passed", command, durationMs: r.durationMs });
      continue;
    }
    const summary = r.timedOut ? `timed out after ${recipe.timeouts.command_seconds}s` : `exit code ${r.code}`;
    checks.push(failCheck(`basics.${id}`, summary, r.timedOut ? "timeout" : `${r.stdout}\n${r.stderr}`, command, r.durationMs));
    break;
  }
  return checks;
}

/** M0-compatible entry: basics only, in place. */
export async function runVerify(workspace: string, run: ShellRun = hostShellRun): Promise<VerifyReport> {
  const loaded = loadRecipe(workspace);
  if (!loaded.ok) return report(loaded.errors.map((e) => ({ id: "recipe", result: "misconfigured", summary: e })));
  const missing = BASIC_CHECKS.filter((c) => loaded.recipe.commands[c] === undefined);
  if (missing.length) {
    return report(missingRecipeKeys(loaded.recipe, { testSelect: false, e2e: false }).filter((c) => c.id.startsWith("basics.")));
  }
  return report(await runBasics(workspace, loaded.recipe, run));
}

async function cleanWorktree(repo: string, dir: string, sha: string): Promise<void> {
  if (existsSync(dir)) {
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: repo });
    rmSync(dir, { recursive: true, force: true });
  }
  mkdirSync(dirname(dir), { recursive: true });
  await git(repo, "worktree", "add", "--detach", "--force", dir, sha);
}

async function dropWorktree(repo: string, dir: string): Promise<void> {
  await exec("git", ["worktree", "remove", "--force", dir], { cwd: repo });
  rmSync(dir, { recursive: true, force: true });
}

function selectCommand(recipe: Recipe, verification: string, tag: string): string | undefined {
  const template = verification === "e2e" ? recipe.commands.e2e : recipe.commands.test_select;
  return template?.replaceAll("{tag}", tag);
}

export interface FullVerifyInput {
  /** Any checkout of the repo (worktrees are created from it). */
  repo: string;
  baseSha: string;
  headSha: string;
  spec: Spec;
  plan: Plan;
  implement: ImplementReport;
  /** Acceptance criteria in this job's scope. */
  acIds: string[];
  /** Holdout tests written from the spec; `dir` holds them at their repo-relative paths. */
  holdout?: { report: Holdout; dir: string };
  /** The bug's reproduction test (also checked fail-on-base / pass-on-head). */
  reproTest?: { ac: string; file: string; name: string };
  /**
   * The feature flag this change ships behind (off by default). Verify then also runs the base
   * branch's own tests against the change, to prove nothing changes while the flag is off.
   */
  darkFlag?: string;
  /** Every criterion only has to keep passing (removing a released flag): no base-fails check. */
  regressionOnly?: boolean;
  /**
   * This change removes a released feature flag. Deleting the flag's "off" tests is the job, so
   * removed tests and assertions are flagged for the human reviewer instead of failing Verify.
   */
  flagRemoval?: boolean;
  /** Where clean worktrees are created. */
  scratch: string;
  run?: ShellRun;
  /** Called before each check that runs a command (flag `factory_activity`). */
  onCheck?: OnCheck;
}

/**
 * The full deterministic Verify gate (ADR-0009), run in clean worktrees:
 * basics → traceability → base-fails/head-passes → diff hygiene → diff coverage → holdout.
 * Fails closed when the recipe does not declare what a gate needs.
 */
export async function runFullVerify(input: FullVerifyInput): Promise<VerifyReport> {
  const run = input.run ?? hostShellRun;
  const headDir = join(input.scratch, "head");
  const baseDir = join(input.scratch, "base");
  await cleanWorktree(input.repo, headDir, input.headSha);
  try {
    const loaded = loadRecipe(headDir);
    if (!loaded.ok) return report(loaded.errors.map((e) => ({ id: "recipe", result: "misconfigured", summary: e })));
    const recipe = loaded.recipe;
    const scoped = input.spec.acceptance_criteria.filter((a) => input.acIds.includes(a.id));
    const automated = scoped.filter((a) => a.verification === "automated-test" || a.verification === "regression-test" || a.verification === "e2e");
    const needsTestSelect = scoped.some((a) => a.verification === "automated-test" || a.verification === "regression-test") || !!input.holdout;
    const missing = missingRecipeKeys(recipe, {
      testSelect: needsTestSelect,
      e2e: scoped.some((a) => a.verification === "e2e"),
    });
    if (missing.length) return report(missing);
    const timeout = recipe.timeouts.command_seconds * 1000;

    // 1. Basics.
    const checks = await runBasics(headDir, recipe, run, input.onCheck);
    if (checks.some((c) => c.result === "fail")) return report(checks);

    // 2a. Empty-match probe (head only): test_select must exit non-zero when no test matches the tag,
    // otherwise its exit code cannot show that any tagged test ran (CONV-5).
    if (needsTestSelect) {
      const probe = selectCommand(recipe, "automated-test", `codeplant-no-such-test-${randomBytes(6).toString("hex")}`)!;
      await input.onCheck?.("trace.select");
      const r = await run(probe, headDir, timeout);
      if (r.code === 0 && !r.timedOut) {
        checks.push({
          id: "trace.select",
          result: "misconfigured",
          summary: "commands.test_select exits 0 when no test matches the tag, so it cannot show that tagged tests ran; it must exit non-zero on an empty match",
          command: probe,
        });
        return report(checks);
      }
    }

    // 2b. Traceability: each automated AC has tagged tests that exist and pass on head.
    const testsFor = (ac: string) => {
      const t = input.implement.tests.filter((x) => x.ac === ac);
      if (input.reproTest?.ac === ac) t.push(input.reproTest);
      return t;
    };
    for (const ac of automated) {
      const tests = testsFor(ac.id);
      if (!tests.length) {
        checks.push(failCheck(`trace.${ac.id}`, "no test tagged with this acceptance criterion", `no tests for ${ac.id}`));
        continue;
      }
      const absent = [...new Set(tests.map((t) => t.file).filter((f) => !existsSync(join(headDir, f))))];
      if (absent.length) {
        checks.push(failCheck(`trace.${ac.id}`, `listed test file(s) do not exist on head: ${absent.join(", ")}`, absent.map((f) => `missing: ${f}`).join("\n")));
        continue;
      }
      const cmd = selectCommand(recipe, ac.verification, ac.id)!;
      await input.onCheck?.(`trace.${ac.id}`);
      const r = await run(cmd, headDir, timeout);
      checks.push(
        r.code === 0 && !r.timedOut
          ? { id: `trace.${ac.id}`, result: "pass", summary: `${tests.length} tagged test(s) pass`, command: cmd }
          : failCheck(`trace.${ac.id}`, "tagged tests fail on head", `${r.stdout}\n${r.stderr}`, cmd),
      );
    }

    // 3. Base fails: the same tests must fail without the change (automated-test ACs only; regression-test
    // criteria guard behaviour that already works, so their tests pass on base by design).
    const unit = input.regressionOnly ? [] : automated.filter((a) => a.verification === "automated-test" && testsFor(a.id).length);
    if (unit.length && !checks.some((c) => c.result === "fail")) {
      await cleanWorktree(input.repo, baseDir, input.baseSha);
      try {
        if (recipe.commands.install) await run(recipe.commands.install, baseDir, timeout, "egress");
        for (const ac of unit) {
          const files = testsFor(ac.id).map((t) => t.file);
          const absent = files.filter((f) => !existsSync(join(headDir, f)));
          if (absent.length) {
            checks.push(failCheck(`basefail.${ac.id}`, `listed test file(s) do not exist on head: ${absent.join(", ")}`, absent.map((f) => `missing: ${f}`).join("\n")));
            continue;
          }
          for (const f of files) {
            mkdirSync(dirname(join(baseDir, f)), { recursive: true });
            cpSync(join(headDir, f), join(baseDir, f));
          }
          const cmd = selectCommand(recipe, ac.verification, ac.id)!;
          await input.onCheck?.(`basefail.${ac.id}`);
          const r = await run(cmd, baseDir, timeout);
          checks.push(
            r.code !== 0 || r.timedOut
              ? { id: `basefail.${ac.id}`, result: "pass", summary: "tests fail without the change, as they should" }
              : failCheck(`basefail.${ac.id}`, "tests also pass on the base commit, so they prove nothing", `${r.stdout}\n${r.stderr}`, cmd),
          );
          await git(baseDir, "checkout", "--quiet", "--", ".");
          await git(baseDir, "clean", "-fdq", "-e", "node_modules");
        }
      } finally {
        await dropWorktree(input.repo, baseDir);
      }
    }

    const nameStatus = await git(headDir, "diff", "--name-status", "--no-renames", input.baseSha, input.headSha);
    const changes = nameStatus
      .split("\n")
      .filter(Boolean)
      .map((l) => {
        const [status, ...rest] = l.split("\t");
        return { status: status ?? "?", path: rest.join("\t") };
      });

    // 3b. Dark launch: with the flag off, the base branch's own tests still pass on the change.
    if (input.darkFlag && !checks.some((c) => c.result === "fail")) {
      checks.push(await darkCheck(input, recipe, changes, run, timeout));
    }

    // 4. Diff hygiene.
    const diff = (await exec("git", ["diff", "-U0", "--no-color", input.baseSha, input.headSha], { cwd: headDir })).stdout;
    const lines = diffLines(diff);
    const weakened = weakenedTests(lines);
    const guard = [
      ...checkGuardrails(changes, input.plan, recipe, { allowKnowledge: true, allowDeletedTests: input.flagRemoval }),
      ...(input.flagRemoval ? [] : weakened),
    ];
    checks.push(guard.length ? failCheck("hygiene.guardrails", guard.join("; "), guard.join("\n")) : { id: "hygiene.guardrails", result: "pass", summary: "no guardrail violations" });
    const removed = input.flagRemoval
      ? [...changes.filter((c) => c.status === "D" && TEST_FILE.test(c.path)).map((c) => `deleted test file ${c.path}`), ...weakened]
      : [];
    if (removed.length) {
      checks.push({ id: "hygiene.removed_tests", result: "flag", summary: `the flag removal deletes tests; check they only covered the flag being off: ${removed.join("; ")}` });
    }
    const secrets = findSecrets(lines);
    checks.push(secrets.length ? failCheck("hygiene.secrets", secrets.join("; "), secrets.join("\n")) : { id: "hygiene.secrets", result: "pass", summary: "no secrets found" });
    const readAt = async (sha: string) => {
      const r = await exec("git", ["show", `${sha}:package.json`], { cwd: headDir });
      return r.code === 0 ? r.stdout : null;
    };
    const deps = newDependencies(await readAt(input.baseSha), await readAt(input.headSha)).filter((d) => !recipe.dependency_allowlist.includes(d));
    checks.push(deps.length ? { id: "hygiene.dependencies", result: "flag", summary: `new dependencies need a human look: ${deps.join(", ")}` } : { id: "hygiene.dependencies", result: "pass", summary: "no unlisted new dependencies" });
    const suspicious = findSuspicious(lines);
    checks.push(suspicious.length ? { id: "hygiene.suspicious", result: "flag", summary: suspicious.join("; ") } : { id: "hygiene.suspicious", result: "pass", summary: "nothing suspicious" });
    const churn = lines.reduce((n, f) => n + f.added.length + f.removed.length, 0);
    const budget = Math.max(2 * input.plan.size.est_lines, input.plan.size.est_lines + 100);
    checks.push(churn > budget ? { id: "hygiene.size", result: "flag", summary: `${churn} changed lines vs ~${input.plan.size.est_lines} planned` } : { id: "hygiene.size", result: "pass", summary: `${churn} changed lines, within plan` });

    // 5. Diff coverage.
    if (recipe.commands.coverage) {
      await input.onCheck?.("coverage.diff");
      const r = await run(recipe.commands.coverage, headDir, timeout);
      const reportPath = join(headDir, recipe.coverage_report);
      if (r.code !== 0 || !existsSync(reportPath)) {
        checks.push(failCheck("coverage.diff", r.code !== 0 ? `coverage command failed (exit ${r.code})` : `no coverage report at ${recipe.coverage_report}`, `${r.stdout}\n${r.stderr}`, recipe.commands.coverage));
      } else {
        const cov = diffCoverage(addedLines(diff), parseLcov(readFileSync(reportPath, "utf8"), headDir));
        const ratio = cov.instrumentable ? cov.covered / cov.instrumentable : 1;
        const summary = cov.instrumentable ? `${(ratio * 100).toFixed(0)}% of ${cov.instrumentable} changed lines covered (need ${(recipe.diff_coverage_threshold * 100).toFixed(0)}%)` : "no instrumentable changed lines";
        checks.push(
          ratio >= recipe.diff_coverage_threshold
            ? { id: "coverage.diff", result: "pass", summary }
            : failCheck("coverage.diff", summary, cov.uncovered.slice(0, 40).map((u) => `${u.file}:${u.line}`).join("\n")),
        );
      }
    } else {
      checks.push({ id: "coverage.diff", result: "skipped", summary: "opted out in the recipe (coverage: false)" });
    }

    // 6. Holdout tests (never seen by Implement).
    if (input.holdout) {
      // Copy the folders that hold the listed test files, not only the files themselves: tests
      // often import a shared helper that has no tests of its own. Other holdout output (say a
      // file under src/) is never copied, so holdout files cannot replace the change's code.
      for (const d of new Set(input.holdout.report.tests.map((t) => dirname(t.file)))) {
        const src = join(input.holdout.dir, d);
        if (existsSync(src)) cpSync(src, join(headDir, d), { recursive: true });
      }
      const acs = [...new Set(input.holdout.report.tests.map((t) => t.ac))].filter((a) => input.acIds.includes(a));
      for (const ac of acs) {
        const verification = scoped.find((a) => a.id === ac)?.verification ?? "automated-test";
        const cmd = selectCommand(recipe, verification === "e2e" ? "e2e" : "automated-test", ac)!;
        await input.onCheck?.(`holdout.${ac}`);
        const r = await run(cmd, headDir, timeout);
        checks.push(
          r.code === 0 && !r.timedOut
            ? { id: `holdout.${ac}`, result: "pass", summary: "holdout tests pass" }
            : failCheck(`holdout.${ac}`, "holdout tests (written independently from the spec) fail", `${r.stdout}\n${r.stderr}`, cmd),
        );
      }
    }
    return report(checks);
  } finally {
    await dropWorktree(input.repo, headDir);
  }
}

/**
 * `flag.default-off`: the change's code with the base branch's tests (test files the change added
 * are removed, test files it edited are restored). Those tests know nothing of the flag, so they
 * run with it off; if they still pass, users see no difference until someone turns it on.
 * An edited test file whose base version already names the flag comes from an earlier change
 * request of the same feature and turns the flag on itself: it keeps the change's version, since
 * this change may change the flagged behaviour it tests.
 */
async function darkCheck(input: FullVerifyInput, recipe: Recipe, changes: { status: string; path: string }[], run: ShellRun, timeout: number): Promise<VerifyCheck> {
  const id = "flag.default-off";
  const command = recipe.commands.test!;
  const dir = join(input.scratch, "dark");
  await cleanWorktree(input.repo, dir, input.headSha);
  try {
    const tests = changes.filter((c) => TEST_FILE.test(c.path));
    let added = 0;
    let edited = 0;
    let kept = 0;
    for (const t of tests) {
      if (t.status === "A") {
        rmSync(join(dir, t.path), { force: true });
        added++;
      } else if (t.status !== "D" && (await git(dir, "show", `${input.baseSha}:${t.path}`)).includes(input.darkFlag!)) {
        kept++;
      } else {
        await git(dir, "checkout", "--quiet", input.baseSha, "--", t.path);
        edited++;
      }
    }
    await input.onCheck?.(id);
    if (recipe.commands.install) await run(recipe.commands.install, dir, timeout, "egress");
    const r = await run(command, dir, timeout);
    const parts = [
      added ? `${added} new test file(s) left out` : "",
      edited ? `${edited} edited test file(s) set back` : "",
      kept ? `${kept} edited test file(s) that turn \`${input.darkFlag}\` on kept` : "",
    ].filter(Boolean);
    const restored = parts.length ? ` (${parts.join(", ")})` : "";
    return r.code === 0 && !r.timedOut
      ? { id, result: "pass", summary: `the base branch's tests pass with \`${input.darkFlag}\` off${restored}`, command }
      : failCheck(
          id,
          `the base branch's tests fail with \`${input.darkFlag}\` off, so the change is visible before the flag is turned on${restored}`,
          `${r.stdout}\n${r.stderr}`,
          command,
        );
  } finally {
    await dropWorktree(input.repo, dir);
  }
}

/** Basics only, in a clean worktree of `sha` (merge queue batches). */
export async function runCleanBasics(repo: string, sha: string, scratch: string, run: ShellRun = hostShellRun): Promise<VerifyReport> {
  const dir = join(scratch, "batch");
  await cleanWorktree(repo, dir, sha);
  try {
    const loaded = loadRecipe(dir);
    if (!loaded.ok) return report(loaded.errors.map((e) => ({ id: "recipe", result: "misconfigured", summary: e })));
    return report(await runBasics(dir, loaded.recipe, run));
  } finally {
    await dropWorktree(repo, dir);
  }
}
