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
      test_select: z.string().optional(),
      coverage: z.string().optional(),
      run: z.string().optional(),
      preview: z.string().optional(),
      e2e: z.string().optional(),
    })
    .strict(),
  protected_paths: z.array(z.string()).default([]),
  timeouts: z.object({ command_seconds: z.number().positive().default(900) }).default({}),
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
