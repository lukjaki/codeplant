import { parse } from "yaml";
import type { JobInfo } from "./jobs.js";
import type { Http } from "./ports.js";

export type FloorState = "live" | "offline" | "unavailable";
export type RunnerState =
  | "stopped"
  | "starting"
  | "stopping"
  | "running-owned"
  | "running-external"
  | "missing-cli"
  | "missing-config"
  | "failed";
export interface FloorSnapshot {
  runner: RunnerState;
  server: string;
  status: FloorState;
  projects: FloorProject[];
  jobs: JobInfo[];
}
export interface FloorProject {
  id: string;
  repo: string;
  forge: "github" | "gitlab";
  base?: string;
  agents: Record<string, string>;
}
export interface JobDetail {
  id: string;
  issue?: number;
  note?: string;
  activity?: string;
  branch?: string;
  unavailable?: boolean;
}

export function webUrl(value: string): string | undefined {
  try {
    const url = new URL(value);
    if ((url.protocol === "https:" || url.protocol === "http:") && !url.username && !url.password) return url.href;
  } catch {
    // An invalid URL cannot be handed to the operating system.
  }
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function agentName(spec: unknown): string {
  const agent = record(spec) ? spec : {};
  const name = agent.driver === "codex" ? "Codex" : agent.driver === "acp" ? "ACP" : "Claude Code";
  return typeof agent.model === "string" && agent.model ? name + " · " + agent.model : name;
}

// An offline preview uses the local config. Online, only include projects returned by the runner.
// Never forward a config, env, command or raw job to the webview.
export function floorProjects(body: unknown, yaml: string, offline = false): FloorProject[] {
  let local: unknown[] = [];
  try {
    const config: unknown = parse(yaml);
    if (record(config) && Array.isArray(config.projects)) local = config.projects;
  } catch {
    // The runner may still serve its last valid configuration.
  }
  if (offline) body = local.filter(record).map((p) => ({ id: p.id, repo: p.repo, forge: p.forge ?? "github" }));
  if (!Array.isArray(body)) return [];
  return body.flatMap((p): FloorProject[] => {
    if (
      !record(p) ||
      typeof p.id !== "string" ||
      typeof p.repo !== "string" ||
      (p.forge !== "github" && p.forge !== "gitlab")
    )
      return [];
    const config = local.find((c) => record(c) && c.id === p.id && c.repo === p.repo && (c.forge ?? "github") === p.forge);
    const agents: Record<string, string> = {};
    if (record(config)) {
      for (const key of ["grill", "reproduce", "plan", "implement", "review"]) {
        agents[key] = agentName((record(config.agents) && config.agents[key]) || config.agent);
      }
    }
    const root =
      p.forge === "github"
        ? "https://github.com"
        : record(config)
          ? typeof config.gitlab_base_url === "string"
            ? config.gitlab_base_url
            : "https://gitlab.com"
          : undefined;
    const parts = p.repo.split("/");
    const base =
      root && parts.length > 1 && parts.every((s) => s && s !== "." && s !== "..")
        ? webUrl(root.replace(/\/+$/, "") + "/" + parts.map(encodeURIComponent).join("/"))
        : undefined;
    return [{ id: p.id, repo: p.repo, forge: p.forge, base, agents }];
  });
}

export function issueUrl(p: FloorProject | undefined, number: number): string | undefined {
  if (!p?.base || !Number.isSafeInteger(number) || number < 1) return;
  return webUrl(p.base + (p.forge === "gitlab" ? "/-" : "") + "/issues/" + number);
}

export function reviewUrl(p: FloorProject | undefined, cr?: string): string | undefined {
  if (!p?.base || !cr) return;
  const prefix = p.base + (p.forge === "gitlab" ? "/-/merge_requests/" : "/pull/");
  if (cr.startsWith(prefix) && /^\d+\/?$/.test(cr.slice(prefix.length))) return webUrl(cr);
}

export async function fetchDetail(http: Http, server: string, id: string): Promise<JobDetail> {
  try {
    const { status, body } = await http.getJson(server + "/api/jobs/" + encodeURIComponent(id));
    if (status === 200 && record(body) && record(body.job) && body.job.id === id) {
      const job = body.job;
      const text = (s: unknown) => (typeof s === "string" ? s.slice(0, 1500) : undefined);
      return {
        id,
        issue: typeof job.sub_issue === "number" ? job.sub_issue : undefined,
        note: text(job.note),
        branch: text(job.branch),
        activity: record(job.activity) ? text(job.activity.action) : undefined,
      };
    }
  } catch {
    // Still show the summary when details are unavailable.
  }
  return { id, unavailable: true };
}
