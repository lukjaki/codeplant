import { existsSync } from "node:fs";
import { join } from "node:path";
import type { Project } from "./config.js";
import type { Plan, Spec } from "./contract/schemas.js";
import { TEST_FILE } from "./diff.js";
import type { Recipe } from "./recipe.js";
import { matchesAny } from "./util/glob.js";
export interface ChangedFile {
  status: string;
  path: string;
}

export interface PlanCheckResult {
  /** The plan is invalid: the Plan station must try again. */
  errors: string[];
  /** The plan is valid but needs a human check before implementation. */
  triggers: string[];
  /** Files the plan needs under .codeplant/, which only humans may change: implementation cannot succeed. */
  humanOnly: string[];
}

function planPath(file: string): { path: string; isNew: boolean } {
  return file.startsWith("+") ? { path: file.slice(1), isNew: true } : { path: file, isNew: false };
}

export function checkPlan(spec: Spec, plan: Plan, workspace: string, recipe: Recipe, project: Project): PlanCheckResult {
  const errors: string[] = [];
  const triggers: string[] = [];
  const specAcs = new Set(spec.acceptance_criteria.map((a) => a.id));
  const covered = new Set(plan.steps.flatMap((s) => s.covers));

  for (const ac of specAcs) if (!covered.has(ac)) errors.push(`${ac} is not covered by any plan step`);
  for (const ac of covered) if (!specAcs.has(ac)) errors.push(`plan references ${ac}, which is not in the spec`);

  const files = plan.steps.flatMap((s) => s.files).map(planPath);
  for (const f of files) {
    const exists = existsSync(join(workspace, f.path));
    if (f.isNew && exists) errors.push(`${f.path} is marked new (+) but already exists`);
    if (!f.isNew && !exists) errors.push(`${f.path} does not exist (prefix new files with "+")`);
  }

  // A split plan becomes one change request per group, so the size budget applies to each group.
  const { max_plan_files: maxFiles, max_plan_lines: maxLines } = project.limits;
  const sized = plan.split.length > 1 ? plan.split.map((g, i) => ({ label: `split group ${i}: `, size: g.size ?? plan.size })) : [{ label: "", size: plan.size }];
  for (const { label, size } of sized) {
    if (size.files > maxFiles || size.est_lines > maxLines) {
      triggers.push(`${label}size ${size.files} files / ~${size.est_lines} lines is over the project budget (${maxFiles} files / ${maxLines} lines)`);
    }
  }
  const protectedHits = files.filter((f) => matchesAny(f.path, recipe.protected_paths)).map((f) => f.path);
  if (protectedHits.length) triggers.push(`touches protected paths: ${protectedHits.join(", ")}`);
  if (plan.assumptions.length) triggers.push(`${plan.assumptions.length} unresolved assumption(s)`);
  const humanOnly = [...new Set(files.map((f) => f.path).filter((p) => p.startsWith(".codeplant/")))];
  return { errors, triggers, humanOnly };
}

const CI_PATHS = [".github/workflows/**", ".gitlab-ci.yml", ".circleci/**", "Jenkinsfile", "azure-pipelines.yml"];

/**
 * Conflicting files that no agent may resolve: under .codeplant/, CI config, or protected_paths
 * that the job's approved plan does not list. A protected file the plan lists is the job's own
 * work, so the agent may resolve it, as Implement may change it; Verify and review still check
 * the result.
 */
export function guardedConflicts(files: string[], recipe: Recipe, plan?: Plan): string[] {
  const planned = new Set((plan?.steps ?? []).flatMap((s) => s.files).map((f) => planPath(f).path));
  return files.filter(
    (f) => f.startsWith(".codeplant/") || matchesAny(f, CI_PATHS) || (matchesAny(f, recipe.protected_paths) && !planned.has(f)),
  );
}

/**
 * Diff guardrails for Implement (design §2.5). `allowDeletedTests` is for a flag removal, whose job
 * includes deleting the tests of the flag being off (ADR-0021); Verify flags them for the reviewer.
 */
export function checkGuardrails(
  changes: ChangedFile[],
  plan: Plan,
  recipe: Recipe,
  opts: { allowKnowledge?: boolean; allowDeletedTests?: boolean } = {},
): string[] {
  const violations: string[] = [];
  const planned = new Set(plan.steps.flatMap((s) => s.files).map((f) => planPath(f).path));
  for (const c of changes) {
    if (opts.allowKnowledge && c.path.startsWith(".codeplant/knowledge/")) continue;
    if (c.path.startsWith(".codeplant/")) violations.push(`modified codeplant config ${c.path}`);
    else if (matchesAny(c.path, CI_PATHS)) violations.push(`modified CI config ${c.path}`);
    else if (c.status === "D" && TEST_FILE.test(c.path)) {
      if (!opts.allowDeletedTests) violations.push(`deleted test file ${c.path}`);
    }
    else if (matchesAny(c.path, recipe.protected_paths) && !planned.has(c.path)) {
      violations.push(`modified protected path ${c.path} outside the approved plan`);
    }
  }
  return violations;
}
