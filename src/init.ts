import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { loadSkill, renderBrief } from "./brief.js";
import { agentFor, type Project } from "./config.js";
import { InitReportSchema } from "./contract/schemas.js";
import { validateFile } from "./contract/validate.js";
import type { AgentDriver } from "./drivers/types.js";
import type { Forge } from "./forge/types.js";
import { loadRecipe } from "./recipe.js";
import { renderNotice } from "./render.js";
import { HostRunner } from "./sandbox/host.js";
import { exec, git } from "./util/exec.js";
import { archiveRun, commitAll, ensureWorktree, resetIO, uncommittedFiles } from "./workspace.js";

/**
 * `codeplant init` (ADR-0010): an agent reads the repo and drafts `.codeplant/recipe.yml` plus
 * `.codeplant/knowledge/` (importing existing CLAUDE.md, AGENTS.md, CONTRIBUTING.md and ADRs).
 * codeplant validates the recipe and opens a change request for humans to review.
 */
export async function runInit(opts: {
  project: Project;
  forge: Forge;
  driver: AgentDriver;
  dataDir: string;
  log?: (m: string) => void;
}): Promise<{ url: string } | { errors: string[] }> {
  const { project, forge, driver } = opts;
  const log = opts.log ?? (() => {});
  const id = `${project.id}-init-${Date.now()}`;
  const ws = await ensureWorktree(project, opts.dataDir, id, `codeplant/init-${Date.now().toString(36)}`);
  const { outDir } = resetIO(ws.path);
  const existing = ["CLAUDE.md", "AGENTS.md", "CONTRIBUTING.md", "docs/adr", "doc/adr", "GLOSSARY.md"].filter((f) => existsSync(join(ws.path, f)));
  const brief = renderBrief({
    station: "init",
    jobId: id,
    attempt: 1,
    role: [
      "You may create files only under .codeplant/ (the recipe and knowledge). Change nothing else.",
      existing.length ? `Existing guidance to import: ${existing.join(", ")}.` : "There is no existing agent guidance in the repo.",
    ],
    skill: loadSkill("init"),
    inputs: [],
    outputs: [
      { file: ".codeplant/recipe.yml", description: "the recipe: every basic command (install, build, typecheck, lint, format_check, test; false when not applicable), test_select with {tag}, coverage (or false), protected_paths, timeouts" },
      { file: ".codeplant/knowledge/*.md", description: "glossary.md, conventions.md (numbered CONV-n), and any ADR summaries" },
      { file: ".codeplant/out/init.json", description: '{"contract":"codeplant/0.1","summary":"…","imported":["CLAUDE.md",…]}' },
    ],
    doneWhen: ["Every recipe command was run once and works."],
    notes: [],
  });
  writeFileSync(join(ws.path, ".codeplant", "in", "brief.md"), brief);
  const runDir = join(opts.dataDir, "init", id);
  mkdirSync(runDir, { recursive: true });
  log(`init: running ${driver.name} in ${ws.path}`);
  await driver.run({
    station: "init",
    workspace: ws.path,
    readOnly: false,
    timeoutMs: project.limits.station_timeout_seconds * 1000,
    budgetUsd: project.limits.station_budget_usd,
    logPath: join(runDir, "agent.log"),
    runner: new HostRunner(),
    model: agentFor(project, "init").model,
  });
  archiveRun(ws.path, runDir);

  const errors: string[] = [];
  const report = validateFile(join(outDir, "init.json"), InitReportSchema, "json");
  if (!report.ok) errors.push(...report.errors);
  const recipe = loadRecipe(ws.path);
  if (!recipe.ok) errors.push(...recipe.errors);
  const outside = (await uncommittedFiles(ws.path)).filter((f) => !f.startsWith(".codeplant/"));
  if (outside.length) errors.push(`init changed files outside .codeplant/: ${outside.join(", ")}`);
  if (errors.length) return { errors };

  await commitAll(ws.path, "codeplant: add recipe and knowledge drafts");
  await git(ws.path, "push", "--quiet", "-u", project.remote, `${ws.branch}:${ws.branch}`);
  const knowledge = existsSync(join(ws.path, ".codeplant", "knowledge"))
    ? (await exec("git", ["ls-files", ".codeplant/knowledge"], { cwd: ws.path })).stdout.split("\n").filter(Boolean)
    : [];
  const r = report.ok ? report.value : { summary: "", imported: [] };
  const cr = await forge.openChangeRequest({
    head: ws.branch,
    base: project.base_branch,
    title: "codeplant: recipe and knowledge drafts",
    body: renderNotice(
      [
        "### codeplant init",
        "",
        r.summary,
        "",
        `**Recipe:** \`.codeplant/recipe.yml\` (validated).`,
        `**Knowledge:** ${knowledge.map((k) => `\`${k}\``).join(", ") || "none"}`,
        `**Imported:** ${r.imported.join(", ") || "nothing"}`,
        "",
        "Review these like any other change: the recipe decides what Verify runs.",
      ].join("\n"),
    ),
  });
  return { url: cr.url };
}
