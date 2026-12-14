import { createHash } from "node:crypto";
import { CONTRACT, type VerifyCheck, type VerifyReport } from "./contract/schemas.js";
import { BASIC_CHECKS, loadRecipe } from "./recipe.js";
import { exec, tail } from "./util/exec.js";

/** Strip volatile details (timings, counts, hex ids) so repeated failures compare equal. */
export function normalizeFailure(text: string): string {
  return text
    .replace(/\x1b\[[0-9;]*m/g, "")
    .replace(/\b[0-9a-f]{7,40}\b/gi, "<hash>")
    .replace(/\d+(\.\d+)?\s*(ms|s|sec|seconds|m)\b/g, "<time>")
    .replace(/\d+/g, "#")
    .replace(/[ \t]+/g, " ")
    .trim();
}

export function signature(checkId: string, output: string): string {
  return createHash("sha1").update(`${checkId}\n${normalizeFailure(output)}`).digest("hex").slice(0, 16);
}

/**
 * Deterministic Verify (ADR-0009). No agent is involved. M0 runs the recipe's basic
 * checks, cheapest first, and stops at the first failure. A check the recipe does not
 * declare makes the whole gate MISCONFIGURED: it fails closed rather than skipping.
 */
export async function runVerify(workspace: string): Promise<VerifyReport> {
  const loaded = loadRecipe(workspace);
  if (!loaded.ok) {
    return {
      contract: CONTRACT,
      result: "misconfigured",
      checks: loaded.errors.map((e) => ({ id: "recipe", result: "misconfigured", summary: e })),
    };
  }
  const { recipe } = loaded;
  const missing = BASIC_CHECKS.filter((c) => recipe.commands[c] === undefined);
  if (missing.length) {
    return {
      contract: CONTRACT,
      result: "misconfigured",
      checks: missing.map((c) => ({
        id: `basics.${c}`,
        result: "misconfigured",
        summary: `recipe does not declare commands.${c}${c === "test" ? "" : " (set it to false if the repo has no such step)"}`,
      })),
    };
  }

  const checks: VerifyCheck[] = [];
  for (const id of BASIC_CHECKS) {
    const command = recipe.commands[id];
    if (command === false || command === undefined) {
      checks.push({ id: `basics.${id}`, result: "skipped", summary: "declared as not applicable in the recipe" });
      continue;
    }
    const r = await exec(command, [], {
      cwd: workspace,
      shell: true,
      timeoutMs: recipe.timeouts.command_seconds * 1000,
      env: { ...process.env, CI: "1" },
    });
    const output = `${r.stdout}\n${r.stderr}`;
    if (r.code === 0 && !r.timedOut) {
      checks.push({ id: `basics.${id}`, result: "pass", summary: "passed", command, durationMs: r.durationMs });
      continue;
    }
    const excerpt = tail(output.trim(), 80);
    const sig = signature(`basics.${id}`, r.timedOut ? "timeout" : excerpt);
    checks.push({
      id: `basics.${id}`,
      result: "fail",
      summary: r.timedOut ? `timed out after ${recipe.timeouts.command_seconds}s` : `exit code ${r.code}`,
      command,
      durationMs: r.durationMs,
      log_excerpt: excerpt,
      signature: sig,
    });
    return { contract: CONTRACT, result: "fail", checks, signature: sig };
  }
  return { contract: CONTRACT, result: "pass", checks };
}
