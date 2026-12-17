import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { CONTRACT } from "./contract/schemas.js";
import { formatIssues } from "./contract/validate.js";

/**
 * Basic Verify checks, cheapest first. Every one must be declared in the recipe:
 * a command string, or `false` to state explicitly that the repo has no such step.
 * `test` cannot be disabled. A missing key makes Verify fail closed (MISCONFIGURED).
 */
export const BASIC_CHECKS = ["install", "build", "typecheck", "lint", "format_check", "test"] as const;
export type BasicCheck = (typeof BASIC_CHECKS)[number];

const optionalStep = z.union([z.string().trim().min(1), z.literal(false)]).optional();

export const RecipeSchema = z.object({
  contract: z.literal(CONTRACT),
  image: z.string().optional(),
  commands: z
    .object({
      install: optionalStep,
      build: optionalStep,
      typecheck: optionalStep,
      lint: optionalStep,
      format_check: optionalStep,
      test: z.string().trim().min(1).optional(),
      /** Runs only tests whose name contains {tag} (e.g. "AC-3"). Required when the spec has automated ACs. */
      test_select: z.string().optional(),
      /** Produces an lcov report at coverage_report; `false` opts out of the diff-coverage gate explicitly. */
      coverage: optionalStep,
      run: z.string().optional(),
      preview: z.string().optional(),
      e2e: z.string().optional(),
    })
    .strict(),
  coverage_report: z.string().default("coverage/lcov.info"),
  diff_coverage_threshold: z.number().min(0).max(1).default(0.8),
  /** New dependencies outside this list are flagged for human attention. */
  dependency_allowlist: z.array(z.string()).default([]),
  protected_paths: z.array(z.string()).default([]),
  /**
   * How this repo does feature flags. Features that split into several change requests ship
   * behind a flag, so each one can merge to the base branch with the feature switched off.
   */
  feature_flags: z
    .object({
      /** For agents: how to declare a flag, check it in code, turn it on in a test, and remove it. Flags must be off by default. */
      guide: z.string().trim().min(1),
    })
    .strict()
    .optional(),
  timeouts: z.object({ command_seconds: z.number().positive().default(900) }).default({}),
  /** Scheduler settings (flag `overlap_hold`). `shared_files`: glob patterns, as in protected_paths, that many jobs may change at once. */
  scheduling: z.object({ shared_files: z.array(z.string()).default([]) }).strict().default({}),
});
export type Recipe = z.infer<typeof RecipeSchema>;

export const RECIPE_PATH = ".codeplant/recipe.yml";

export function loadRecipe(workspace: string): { ok: true; recipe: Recipe } | { ok: false; errors: string[] } {
  const path = join(workspace, RECIPE_PATH);
  if (!existsSync(path)) return { ok: false, errors: [`missing ${RECIPE_PATH}`] };
  let data: unknown;
  try {
    data = parseYaml(readFileSync(path, "utf8"));
  } catch (e) {
    return { ok: false, errors: [`cannot parse ${RECIPE_PATH}: ${(e as Error).message}`] };
  }
  const result = RecipeSchema.safeParse(data);
  if (!result.success) return { ok: false, errors: formatIssues(result.error).map((m) => `${RECIPE_PATH}: ${m}`) };
  return { ok: true, recipe: result.data };
}
