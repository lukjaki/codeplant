import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { formatIssues } from "./contract/validate.js";

/**
 * Server-side ("governance") configuration. In local mode it lives in
 * ~/.codeplant/config.yml. Approvers, allowlists and budgets live here, never in
 * the repo (ADR-0013).
 */
export const ProjectSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
  forge: z.literal("github"),
  repo: z.string().regex(/^[^/\s]+\/[^/\s]+$/, "owner/name"),
  local_path: z.string().min(1),
  base_branch: z.string().default("main"),
  remote: z.string().default("origin"),
  trigger_label: z.string().default("codeplant"),
  trigger_allowlist: z.array(z.string()).min(1),
  approvers: z.array(z.string()).min(1),
  agent: z
    .object({
      driver: z.literal("claude-code").default("claude-code"),
      command: z.string().default("claude"),
      model: z.string().optional(),
      implement_allowed_tools: z.array(z.string()).default(["Read", "Glob", "Grep", "Edit", "Write", "Bash"]),
    })
    .default({}),
  limits: z
    .object({
      station_timeout_seconds: z.number().positive().default(1800),
      station_budget_usd: z.number().positive().optional(),
      station_retries: z.number().int().min(0).default(2),
      repair_retries: z.number().int().min(0).default(3),
      max_plan_files: z.number().int().positive().default(15),
      max_plan_lines: z.number().int().positive().default(400),
    })
    .default({}),
});
export type Project = z.infer<typeof ProjectSchema>;

export const ConfigSchema = z.object({
  data_dir: z.string().default("~/.codeplant/data"),
  poll_interval_seconds: z.number().positive().default(60),
  projects: z.array(ProjectSchema).min(1),
});
export type Config = z.infer<typeof ConfigSchema>;

export const DEFAULT_CONFIG_PATH = join(homedir(), ".codeplant", "config.yml");

export function expandHome(p: string): string {
  return p === "~" || p.startsWith("~/") ? join(homedir(), p.slice(1)) : p;
}

export function parseConfig(data: unknown): Config {
  const result = ConfigSchema.safeParse(data);
  if (!result.success) throw new Error(`invalid codeplant config:\n  ${formatIssues(result.error).join("\n  ")}`);
  const cfg = result.data;
  const ids = new Set<string>();
  for (const p of cfg.projects) {
    if (ids.has(p.id)) throw new Error(`invalid codeplant config: duplicate project id ${p.id}`);
    ids.add(p.id);
    p.local_path = resolve(expandHome(p.local_path));
  }
  cfg.data_dir = resolve(expandHome(cfg.data_dir));
  return cfg;
}

export function loadConfig(path = DEFAULT_CONFIG_PATH): Config {
  if (!existsSync(path)) {
    throw new Error(`no config at ${path}. Run \`codeplant config example > ${path}\` and edit it.`);
  }
  return parseConfig(parseYaml(readFileSync(path, "utf8")));
}

export const EXAMPLE_CONFIG = `# codeplant local config (governance settings; never commit this to a repo)
data_dir: ~/.codeplant/data
poll_interval_seconds: 60
projects:
  - id: my-app
    forge: github
    repo: owner/my-app              # GitHub owner/name
    local_path: ~/projects/my-app   # a local clone; codeplant adds worktrees next to it
    base_branch: main
    trigger_label: codeplant        # adding this label (by an allowlisted user) starts a job
    trigger_allowlist: [your-github-login]
    approvers: [your-github-login]  # may /approve-spec, /approve-plan, /retry, /abandon
    agent:
      driver: claude-code
      # model: claude-opus-5-5
    limits:
      station_timeout_seconds: 1800
      # station_budget_usd: 5
      repair_retries: 3
`;
