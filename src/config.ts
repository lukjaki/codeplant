import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";
import { formatIssues } from "./contract/validate.js";
import { applyFlags, isOn } from "./flags.js";
import { DEFAULT_PRIORITY_AGING_MINUTES } from "./priority.js";

/**
 * Governance configuration (ADR-0013). Local mode reads ~/.codeplant/config.yml; the team
 * server reads its own file. Approvers, allowlists, agents, budgets and secrets live here,
 * never in the repo.
 */

export const AgentSpecSchema = z.object({
  driver: z.enum(["claude-code", "codex", "acp"]).default("claude-code"),
  command: z.string().optional(),
  args: z.array(z.string()).default([]),
  model: z.string().optional(),
  implement_allowed_tools: z.array(z.string()).optional(),
});
export type AgentSpec = z.infer<typeof AgentSpecSchema>;

/** With `factory_activity` on: the default minutes of silence before a job shows quiet. */
export const QUIET_MINUTES_DEFAULT = 10;
/** With `factory_activity` on: the default minutes of silence before a job is stalled. */
export const STALL_MINUTES_DEFAULT_ACTIVITY = 20;
/** With `factory_activity` off: the default stall_minutes, as before. */
const STALL_MINUTES_DEFAULT = 120;

export const STATION_AGENT_KEYS = ["grill", "reproduce", "plan", "holdout", "implement", "review", "init"] as const;

export const ProjectSchema = z.object({
  id: z.string().regex(/^[a-z0-9][a-z0-9-]*$/, "lowercase letters, digits and dashes"),
  forge: z.enum(["github", "gitlab"]).default("github"),
  repo: z.string().regex(/^[^/\s]+(\/[^/\s]+)+$/, "owner/name (GitLab: group/subgroup/name)"),
  gitlab_base_url: z.string().url().default("https://gitlab.com"),
  local_path: z.string().min(1),
  base_branch: z.string().default("main"),
  remote: z.string().default("origin"),
  trigger_label: z.string().default("codeplant"),
  /** IANA time zone for the production window (flag `production_plan`); unset means the server's zone. */
  timezone: z
    .string()
    .refine((tz) => {
      try {
        new Intl.DateTimeFormat("en-US", { timeZone: tz });
        return true;
      } catch {
        return false;
      }
    }, "an IANA time zone name, such as Europe/Warsaw")
    .optional(),
  trigger_allowlist: z.array(z.string()).min(1),
  approvers: z.array(z.string()).min(1),
  /** Who may `/merge`; defaults to the approvers. */
  mergers: z.array(z.string()).optional(),
  /** Secret names (resolved through the secret provider). */
  token_secret: z.string().default("forge_token"),
  webhook_secret: z.string().default("webhook_secret"),
  /** Secrets injected as env vars into agent runs only (e.g. ANTHROPIC_API_KEY). Never the forge token. */
  agent_env_secrets: z.array(z.string()).default([]),
  agent: AgentSpecSchema.default({}),
  agents: z.object(Object.fromEntries(STATION_AGENT_KEYS.map((k) => [k, AgentSpecSchema.optional()])) as Record<
    (typeof STATION_AGENT_KEYS)[number],
    z.ZodOptional<typeof AgentSpecSchema>
  >).default({}),
  review: z
    .object({ lenses: z.array(z.enum(["spec", "standards", "security"])).min(1).default(["spec", "standards", "security"]) })
    .default({}),
  holdout: z.object({ enabled: z.boolean().default(true) }).default({}),
  /** Best-of-N implementation (opt-in, ADR-0015). */
  best_of: z.number().int().min(1).max(4).default(1),
  merge: z
    .object({
      mode: z.enum(["queue", "label-only"]).default("queue"),
      method: z.enum(["merge", "squash", "rebase"]).default("merge"),
      batch_size: z.number().int().min(1).max(16).default(4),
    })
    .default({}),
  triage: z.object({ exclude_labels: z.array(z.string()).default(["wontfix", "question", "duplicate"]) }).default({}),
  egress_allowlist: z.array(z.string()).default([]),
  limits: z
    .object({
      station_timeout_seconds: z.number().positive().default(1800),
      station_budget_usd: z.number().positive().optional(),
      station_retries: z.number().int().min(0).default(2),
      repair_retries: z.number().int().min(0).default(3),
      max_plan_files: z.number().int().positive().default(15),
      max_plan_lines: z.number().int().positive().default(400),
      review_queue_cap: z.number().int().positive().default(5),
      max_concurrent: z.number().int().positive().default(2),
      monthly_budget_usd: z.number().positive().optional(),
      stall_minutes: z.number().positive().optional(),
      /** Minutes of silence before `status` shows a job as quiet (flag `factory_activity`). */
      quiet_minutes: z.number().positive().optional(),
      /** The longest time a job waits for an overlapping job before it starts anyway (flag `overlap_hold`). */
      max_overlap_wait_minutes: z.number().positive().default(120),
      attribution_window_days: z.number().int().positive().default(90),
      /**
       * Minutes a job waits as runnable before it moves up one priority (flag `ticket_priority`).
       * Default 240; `null` turns aging off. With the flag off it is ignored and not validated.
       */
      priority_aging_minutes: z.unknown().optional(),
    })
    .transform(({ stall_minutes, quiet_minutes, priority_aging_minutes, ...rest }, ctx) => {
      const activity = isOn("factory_activity");
      return {
        ...rest,
        stall_minutes: stall_minutes ?? (activity ? STALL_MINUTES_DEFAULT_ACTIVITY : STALL_MINUTES_DEFAULT),
        quiet_minutes: quiet_minutes ?? (activity ? QUIET_MINUTES_DEFAULT : undefined),
        ...(isOn("ticket_priority") ? { priority_aging_minutes: agingMinutes(priority_aging_minutes, ctx) } : {}),
      };
    })
    .superRefine((limits, ctx) => {
      if (limits.quiet_minutes !== undefined && limits.quiet_minutes >= limits.stall_minutes) {
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["quiet_minutes"],
          message: `quiet_minutes (${limits.quiet_minutes}) must be smaller than stall_minutes (${limits.stall_minutes})`,
        });
      }
    })
    .default({}),
});
export type Project = z.infer<typeof ProjectSchema>;

const AgingMinutesSchema = z.number().int().positive().nullable().default(DEFAULT_PRIORITY_AGING_MINUTES);

/** `limits.priority_aging_minutes` with the flag `ticket_priority` on: a positive whole number, or null. */
function agingMinutes(value: unknown, ctx: z.RefinementCtx): number | null {
  const parsed = AgingMinutesSchema.safeParse(value);
  if (parsed.success) return parsed.data;
  for (const issue of parsed.error.issues) ctx.addIssue({ ...issue, path: ["priority_aging_minutes", ...issue.path] });
  return z.NEVER;
}
export type StationAgentKey = (typeof STATION_AGENT_KEYS)[number];

export const ConfigSchema = z.object({
  data_dir: z.string().default("~/.codeplant/data"),
  /** Delete jobs/<id>/runs/ this many days after a job became terminal. Kept forever when absent. */
  data_retention_days: z.number().positive().optional(),
  poll_interval_seconds: z.number().positive().default(60),
  /** Postgres for `serve`; SQLite in data_dir when absent. */
  database_url: z.string().optional(),
  sandbox: z.enum(["host", "docker"]).default("host"),
  docker_image: z.string().default("node:22-bookworm"),
  egress_proxy: z.string().optional(),
  max_concurrent_jobs: z.number().int().positive().default(4),
  /** codeplant's own feature flags to turn on (src/flags.ts); all are off otherwise. */
  flags: z.array(z.string()).default([]),
  secrets: z
    .object({
      provider: z.enum(["file", "env"]).default("file"),
      file: z.string().optional(),
    })
    .default({}),
  server: z
    .object({
      host: z.string().default("127.0.0.1"),
      port: z.number().int().positive().default(7420),
      base_url: z.string().url().optional(),
      /** Without oauth the server only accepts loopback requests and treats everyone as admin. */
      oauth: z
        .object({
          provider: z.enum(["github", "gitlab"]),
          client_id: z.string(),
          client_secret_secret: z.string().default("oauth_client_secret"),
          gitlab_base_url: z.string().url().default("https://gitlab.com"),
        })
        .optional(),
      session_secret_secret: z.string().default("session_secret"),
      admins: z.array(z.string()).default([]),
      operators: z.record(z.array(z.string())).default({}),
    })
    .default({}),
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
  if (cfg.secrets.file) cfg.secrets.file = resolve(expandHome(cfg.secrets.file));
  return cfg;
}

export function loadConfig(path = DEFAULT_CONFIG_PATH): Config {
  if (!existsSync(path)) {
    throw new Error(`no config at ${path}. Run \`codeplant config example > ${path}\` and edit it.`);
  }
  const raw: unknown = parseYaml(readFileSync(path, "utf8"));
  // Turn the flags on before parsing: limit defaults (stall_minutes) depend on them.
  const rawFlags = raw && typeof raw === "object" && "flags" in raw ? raw.flags : undefined;
  if (Array.isArray(rawFlags)) applyFlags(rawFlags.filter((f): f is string => typeof f === "string"));
  const cfg = parseConfig(raw);
  const unknown = applyFlags(cfg.flags);
  if (unknown.length) console.error(`codeplant: ignoring unknown feature flag(s) in ${path}: ${unknown.join(", ")}`);
  return cfg;
}

/** The agent spec for a station: per-station override, else the project default. */
export function agentFor(project: Project, station: StationAgentKey): AgentSpec {
  return project.agents[station] ?? project.agent;
}

export function mergersOf(project: Project): string[] {
  return project.mergers ?? project.approvers;
}

export const EXAMPLE_CONFIG = `# codeplant config (governance settings; never commit this to a repo)
data_dir: ~/.codeplant/data
poll_interval_seconds: 60
sandbox: host                      # docker for one container per job (serve mode)
# database_url: postgres://…       # serve mode; SQLite in data_dir otherwise
# flags: [new_feature]             # turn on codeplant's own feature flags (all off otherwise)
server:
  port: 7420
  # oauth: { provider: github, client_id: Iv1.xxx }   # secret "oauth_client_secret"
  admins: [your-login]
projects:
  - id: my-app
    forge: github                  # or gitlab (+ gitlab_base_url for self-hosted)
    repo: owner/my-app
    local_path: ~/projects/my-app  # a local clone; codeplant adds worktrees next to it
    base_branch: main
    trigger_label: codeplant
    trigger_allowlist: [your-login]
    approvers: [your-login]        # /approve-spec, /approve-plan, /confirm-repro, /retry, /abandon, /attribute
    agent: { driver: claude-code } # or codex, or acp (+ command/args)
    agents:
      review: { driver: claude-code, model: claude-sonnet-5-5 }   # independent reviewer model
    merge: { mode: queue, method: merge, batch_size: 4 }
    limits:
      repair_retries: 3
      review_queue_cap: 5
      # monthly_budget_usd: 200
`;
