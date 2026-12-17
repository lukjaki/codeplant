import { accessSync, constants, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { delimiter, join } from "node:path";
import { parse as parseYaml } from "yaml";
import { agentFor, type Config, loadConfig, type Project, STATION_AGENT_KEYS } from "./config.js";
import { formatIssues } from "./contract/validate.js";
import { isOn } from "./flags.js";
import type { Forge } from "./forge/types.js";
import { PRIORITY_LABELS } from "./priority.js";
import { RECIPE_PATH, RecipeSchema } from "./recipe.js";
import { forgeFactory, secretProvider } from "./runtime.js";
import type { SecretProvider } from "./secrets.js";
import { exec } from "./util/exec.js";

/**
 * `codeplant doctor`: check the local setup before a job runs. Check levels:
 * - `problem`: a failed check, with a fix. Only problems make the exit status fail.
 * - `warning`: a check that did not run, with the reason.
 * - `warning` can also mean "works, but a feature is not set up", with a fix
 *   (for example, missing priority labels with the flag `ticket_priority` on).
 * Secret values never reach the output, only secret names.
 */

export type CheckStatus = "ok" | "warning" | "problem";

export interface CheckResult {
  status: CheckStatus;
  name: string;
  detail: string;
  fix?: string;
}

/** Keep in sync with engines.node in package.json. */
export const NODE_RANGE = ">=22.13";
export const LIVE_PROMPT = "Reply with OK";
export const LIVE_BUDGET_USD = "0.05";
export const LIVE_TIMEOUT_MS = 60_000;
const SIGN_IN_FIX = "run claude and sign in again";

export interface DoctorOptions {
  configPath: string;
  offline?: boolean;
  /** Receives each output line as soon as it is ready. */
  print: (line: string) => void;
  nodeVersion?: string;
  /** Timeout of one live prompt. */
  liveTimeoutMs?: number;
  /** The command that runs `docker info`. */
  dockerCommand?: string;
  /** PATH for the command lookup. */
  path?: string;
  secrets?: (config: Config) => SecretProvider;
  forge?: (project: Project, secrets: SecretProvider) => Promise<Forge>;
}

export interface DoctorReport {
  results: CheckResult[];
  exitCode: 0 | 1;
}

// ---- rendering ----

export function renderCheck(r: CheckResult): string[] {
  const lines = [`${r.status.padEnd(8)}${r.name}: ${r.detail}`];
  if ((r.status === "problem" || (r.status === "warning" && isOn("ticket_priority"))) && r.fix) lines.push(`        fix: ${r.fix}`);
  return lines;
}

export function summaryLine(results: CheckResult[]): string {
  const count = (s: CheckStatus) => results.filter((r) => r.status === s).length;
  const problems = count("problem");
  const verdict = problems ? "fix the problems above, then run codeplant doctor again" : "the setup is ready";
  return `summary: ${count("ok")} ok, ${count("warning")} warning(s), ${problems} problem(s): ${verdict}`;
}

// ---- single checks ----

function parseVersion(v: string): number[] {
  return v
    .trim()
    .replace(/^v/, "")
    .split(".")
    .map((n) => Number.parseInt(n, 10) || 0);
}

function compareVersions(a: number[], b: number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const d = (a[i] ?? 0) - (b[i] ?? 0);
    if (d !== 0) return d;
  }
  return 0;
}

/** Supports the ">=x.y.z" form that package.json uses. */
export function checkNodeVersion(version: string, range: string = NODE_RANGE): CheckResult {
  const min = range.trim().replace(/^>=\s*/, "");
  if (compareVersions(parseVersion(version), parseVersion(min)) >= 0) {
    return { status: "ok", name: "node", detail: `version ${version} meets ${range}` };
  }
  return {
    status: "problem",
    name: "node",
    detail: `version ${version} does not meet ${range}`,
    fix: `install Node ${min} or newer`,
  };
}

async function checkGit(): Promise<CheckResult> {
  try {
    const r = await exec("git", ["--version"], { cwd: tmpdir() });
    if (r.code === 0) return { status: "ok", name: "git", detail: r.stdout.trim() };
    return { status: "problem", name: "git", detail: (r.stderr || r.stdout).trim(), fix: "install git" };
  } catch (e) {
    return { status: "problem", name: "git", detail: `git is not installed (${(e as Error).message})`, fix: "install git" };
  }
}

export function checkDataDir(dataDir: string): CheckResult {
  const name = "data_dir";
  try {
    mkdirSync(dataDir, { recursive: true });
    const probe = join(dataDir, `.doctor-${process.pid}-${Date.now()}`);
    writeFileSync(probe, "ok");
    rmSync(probe);
    return { status: "ok", name, detail: `${dataDir} is writable` };
  } catch (e) {
    return {
      status: "problem",
      name,
      detail: `cannot write to ${dataDir}: ${(e as Error).message}`,
      fix: `make ${dataDir} writable for your user, or set data_dir in the config`,
    };
  }
}

/** Find a command on PATH. A command with a slash is checked as a path. */
export function findCommand(command: string, path = process.env.PATH ?? ""): string | null {
  const candidates = command.includes("/") ? [command] : path.split(delimiter).filter(Boolean).map((d) => join(d, command));
  for (const c of candidates) {
    try {
      accessSync(c, constants.X_OK);
      return c;
    } catch {
      // try the next directory
    }
  }
  return null;
}

const DEFAULT_COMMANDS = { "claude-code": "claude", codex: "codex", acp: "" } as const;

interface AgentUse {
  driver: "claude-code" | "codex" | "acp";
  command: string;
  model?: string;
}

/** Every agent spec the config uses: the project default and each station override. */
function agentUses(config: Config): AgentUse[] {
  const uses: AgentUse[] = [];
  for (const p of config.projects) {
    for (const spec of [p.agent, ...STATION_AGENT_KEYS.map((k) => agentFor(p, k))]) {
      uses.push({ driver: spec.driver, command: spec.command ?? DEFAULT_COMMANDS[spec.driver], model: spec.model });
    }
  }
  return uses;
}

function unique<T>(items: T[], key: (t: T) => string): T[] {
  const seen = new Map<string, T>();
  for (const i of items) if (!seen.has(key(i))) seen.set(key(i), i);
  return [...seen.values()];
}

export function liveArgs(model: string | undefined): string[] {
  const args = ["-p", LIVE_PROMPT, "--output-format", "json", "--max-budget-usd", LIVE_BUDGET_USD, "--tools", ""];
  if (model) args.push("--model", model);
  return args;
}

function loginName(command: string, model: string | undefined): string {
  return `agent login ${command}${model ? ` model ${model}` : ""}`;
}

/** `path` is the resolved command path; `command` is the name in the config. */
async function livePrompt(command: string, path: string, model: string | undefined, timeoutMs: number): Promise<CheckResult> {
  const name = loginName(command, model);
  const problem = (detail: string): CheckResult => ({ status: "problem", name, detail, fix: SIGN_IN_FIX });
  let r;
  try {
    r = await exec(path, liveArgs(model), { cwd: tmpdir(), timeoutMs, maxOutput: 100_000 });
  } catch (e) {
    return problem(`could not start ${command}: ${(e as Error).message}`);
  }
  if (r.timedOut) return problem(`the prompt timed out after ${Math.round(timeoutMs / 1000)}s; doctor stopped ${command}`);
  let parsed: { is_error?: boolean; result?: unknown } | null = null;
  try {
    parsed = JSON.parse(r.stdout) as { is_error?: boolean; result?: unknown };
  } catch {
    // not JSON: handled below
  }
  if (parsed?.is_error) return problem(`claude returned an error: ${String(parsed.result ?? "no error text")}`);
  if (r.code !== 0) return problem(`claude exited with code ${r.code}: ${(r.stderr || r.stdout).trim().slice(0, 500) || "no output"}`);
  if (!parsed) return problem(`claude did not return JSON: ${r.stdout.trim().slice(0, 200)}`);
  return { status: "ok", name, detail: "claude answered the test prompt" };
}

/** Host and path of a git remote URL (https, ssh or scp-like), without ".git". */
export function normaliseRemoteUrl(url: string): { host: string; path: string } | null {
  const u = url.trim();
  const scp = /^(?:[^@/\s]+@)?([^:/\s]+):(?!\/)(.+)$/.exec(u);
  let host: string;
  let path: string;
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(u)) {
    try {
      const parsed = new URL(u);
      host = parsed.hostname;
      path = parsed.pathname;
    } catch {
      return null;
    }
  } else if (scp) {
    host = scp[1]!;
    path = scp[2]!;
  } else return null;
  path = path.replace(/^\/+/, "").replace(/\/+$/, "").replace(/\.git$/, "");
  return { host: host.toLowerCase(), path };
}

function expectedHost(project: Project): string {
  return project.forge === "gitlab" ? new URL(project.gitlab_base_url).hostname.toLowerCase() : "github.com";
}

export async function checkClone(project: Project): Promise<CheckResult> {
  const name = `project ${project.id}: clone`;
  const r = await exec("git", ["remote", "get-url", project.remote], { cwd: project.local_path }).catch((e: Error) => ({
    code: 1,
    stdout: "",
    stderr: e.message,
  }));
  if (r.code !== 0) {
    return {
      status: "problem",
      name,
      detail: `${project.local_path} is not a git clone with the remote "${project.remote}": ${r.stderr.trim()}`,
      fix: `clone ${project.repo} to ${project.local_path}, or set local_path in the config`,
    };
  }
  const url = r.stdout.trim();
  const remote = normaliseRemoteUrl(url);
  const host = expectedHost(project);
  if (!remote) {
    return { status: "problem", name, detail: `cannot read the remote URL ${url}`, fix: `set the "${project.remote}" remote to the URL of ${project.repo}` };
  }
  if (remote.host !== host) {
    return {
      status: "problem",
      name,
      detail: `the remote "${project.remote}" is on ${remote.host}, but the project is on ${host}`,
      fix: `set the "${project.remote}" remote to ${project.repo} on ${host}, or correct ${project.forge === "gitlab" ? "gitlab_base_url" : "forge"} in the config`,
    };
  }
  if (remote.path.toLowerCase() !== project.repo.toLowerCase()) {
    return {
      status: "problem",
      name,
      detail: `the remote "${project.remote}" points to ${remote.path}, but the project repo is ${project.repo}`,
      fix: `set local_path to a clone of ${project.repo}`,
    };
  }
  return { status: "ok", name, detail: `${project.local_path} is a clone of ${project.repo}` };
}

/** The recipe that jobs use: <remote>/<base_branch>, else the local base branch (as src/workspace.ts does). */
export async function checkRecipe(project: Project): Promise<CheckResult> {
  const name = `project ${project.id}: recipe`;
  const remoteRef = `${project.remote}/${project.base_branch}`;
  const hasRemote = (await exec("git", ["rev-parse", "--verify", "--quiet", remoteRef], { cwd: project.local_path })).code === 0;
  const ref = hasRemote ? remoteRef : project.base_branch;
  const r = await exec("git", ["show", `${ref}:${RECIPE_PATH}`], { cwd: project.local_path });
  if (r.code !== 0) {
    return { status: "problem", name, detail: `${RECIPE_PATH} is missing on ${ref}`, fix: "run codeplant init" };
  }
  const fix = `correct ${RECIPE_PATH} on ${project.base_branch}`;
  let data: unknown;
  try {
    data = parseYaml(r.stdout);
  } catch (e) {
    return { status: "problem", name, detail: `cannot parse ${RECIPE_PATH} on ${ref}: ${(e as Error).message}`, fix };
  }
  const parsed = RecipeSchema.safeParse(data);
  if (!parsed.success) {
    return { status: "problem", name, detail: `${RECIPE_PATH} on ${ref} is invalid: ${formatIssues(parsed.error).join("; ")}`, fix };
  }
  return { status: "ok", name, detail: `${RECIPE_PATH} on ${ref} is valid` };
}

async function checkDocker(command: string): Promise<CheckResult> {
  const name = "docker";
  const fix = "start the docker daemon, or set sandbox: host in the config";
  try {
    const r = await exec(command, ["info"], { cwd: tmpdir(), timeoutMs: 30_000, maxOutput: 100_000 });
    if (r.code === 0 && !r.timedOut) return { status: "ok", name, detail: "the docker daemon answers" };
    const why = r.timedOut ? "timed out" : (r.stderr || r.stdout).trim().slice(0, 300) || `exit code ${r.code}`;
    return { status: "problem", name, detail: `docker info failed: ${why}`, fix };
  } catch (e) {
    return { status: "problem", name, detail: `cannot run ${command}: ${(e as Error).message}`, fix: `install docker, or set sandbox: host in the config` };
  }
}

// ---- project forge checks ----

async function defaultForge(project: Project, secrets: SecretProvider): Promise<Forge> {
  const forges = forgeFactory(secrets);
  await forges.prepare([project]);
  return forges.forge(project);
}

function tokenFix(project: Project): string {
  const alt = project.forge === "gitlab" ? "set GITLAB_TOKEN" : "run gh auth login";
  return `store a valid token with codeplant secrets set ${project.token_secret} -p ${project.id}, or ${alt}`;
}

async function forgeChecks(project: Project, secrets: SecretProvider, opts: DoctorOptions, redact: (s: string) => string): Promise<CheckResult[]> {
  const tokenName = `project ${project.id}: forge token`;
  const repoName = `project ${project.id}: repo`;
  const labelName = `project ${project.id}: trigger label`;
  const priorityName = `project ${project.id}: priority labels`;
  const priorityOn = isOn("ticket_priority");
  const skip = (name: string, reason: string): CheckResult => ({ status: "warning", name, detail: `skipped: ${reason}` });
  /** The priority-label check skipped, as a list to append (empty with the flag off). */
  const skipPriority = (reason: string): CheckResult[] => (priorityOn ? [skip(priorityName, reason)] : []);
  if (opts.offline) return [...[tokenName, repoName, labelName].map((n) => skip(n, "--offline")), ...skipPriority("--offline")];

  const tokenSource = (await secrets.get(project.id, project.token_secret).catch(() => undefined))
    ? `secret "${project.token_secret}"`
    : project.forge === "gitlab"
      ? `GITLAB_TOKEN (no secret "${project.token_secret}")`
      : `the gh login (no secret "${project.token_secret}")`;
  const tokenProblem = (detail: string): CheckResult[] => [
    { status: "problem", name: tokenName, detail: redact(detail), fix: tokenFix(project) },
    skip(repoName, `the forge token check failed`),
    skip(labelName, `the forge token check failed`),
    ...skipPriority("the forge token check failed"),
  ];

  let forge: Forge;
  let access;
  try {
    forge = await (opts.forge ?? defaultForge)(project, secrets);
    access = await forge.checkRepoAccess();
  } catch (e) {
    return tokenProblem(`cannot use the token from ${tokenSource}: ${(e as Error).message}`);
  }
  if (access.status === "bad_token") return tokenProblem(`the forge rejected the token from ${tokenSource}: ${access.message}`);
  const token: CheckResult = { status: "ok", name: tokenName, detail: `the forge accepts the token from ${tokenSource}` };
  if (access.status === "no_repo") {
    return [
      token,
      {
        status: "problem",
        name: repoName,
        detail: redact(`cannot read ${project.repo}: ${access.message}`),
        fix: `check repo in the config, and give the token read access to ${project.repo}`,
      },
      skip(labelName, "the repo check failed"),
      ...skipPriority("the repo check failed"),
    ];
  }
  const repo: CheckResult = { status: "ok", name: repoName, detail: `${project.repo} is reachable` };
  let label: CheckResult;
  try {
    label = (await forge.labelExists(project.trigger_label))
      ? { status: "ok", name: labelName, detail: `label "${project.trigger_label}" exists` }
      : {
          status: "problem",
          name: labelName,
          detail: `label "${project.trigger_label}" does not exist in ${project.repo}`,
          fix: `create the label "${project.trigger_label}" in ${project.repo}`,
        };
  } catch (e) {
    label = { status: "problem", name: labelName, detail: redact(`cannot read labels: ${(e as Error).message}`), fix: tokenFix(project) };
  }
  if (!priorityOn) return [token, repo, label];
  return [token, repo, label, await checkPriorityLabels(project, forge, priorityName, redact)];
}

export const PRIORITY_LABELS_FIX = "run codeplant setup or create the labels";

/** Flag `ticket_priority`: missing priority labels break nothing, so the result is a warning, never a problem (D10). */
async function checkPriorityLabels(project: Project, forge: Forge, name: string, redact: (s: string) => string): Promise<CheckResult> {
  const missing: string[] = [];
  try {
    for (const label of PRIORITY_LABELS) if (!(await forge.labelExists(label))) missing.push(label);
  } catch (e) {
    return { status: "warning", name, detail: redact(`cannot read labels: ${(e as Error).message}`), fix: PRIORITY_LABELS_FIX };
  }
  if (missing.length === 0) return { status: "ok", name, detail: "priority labels codeplant:p0..codeplant:p3 exist" };
  return {
    status: "warning",
    name,
    detail: `${missing.map((l) => `"${l}"`).join(", ")} ${missing.length === 1 ? "does" : "do"} not exist in ${project.repo}`,
    fix: PRIORITY_LABELS_FIX,
  };
}

// ---- the full run ----

export async function runDoctor(opts: DoctorOptions): Promise<DoctorReport> {
  const results: CheckResult[] = [];
  const secretValues: string[] = [];
  const redact = (s: string) => secretValues.reduce((acc, v) => (v ? acc.split(v).join("***") : acc), s);
  const add = (r: CheckResult) => {
    const safe = { ...r, detail: redact(r.detail), ...(r.fix ? { fix: redact(r.fix) } : {}) };
    results.push(safe);
    for (const line of renderCheck(safe)) opts.print(line);
  };
  const skip = (name: string, reason: string) => add({ status: "warning", name, detail: `skipped: ${reason}` });

  add(checkNodeVersion(opts.nodeVersion ?? process.versions.node));
  add(await checkGit());

  let config: Config;
  try {
    config = loadConfig(opts.configPath);
    add({ status: "ok", name: "config", detail: `${opts.configPath} loads` });
  } catch (e) {
    add({ status: "problem", name: "config", detail: (e as Error).message, fix: `correct ${opts.configPath}, or run codeplant config example to see a valid config` });
    const reason = "the config check failed";
    skip("data_dir", reason);
    skip("agents", reason);
    skip("projects", reason);
    return finish(results, opts);
  }

  add(checkDataDir(config.data_dir));

  // Agents: the command must exist; claude-code also gets one live prompt per (command, model).
  const uses = agentUses(config);
  const found = new Map<string, string>();
  for (const u of unique(uses, (x) => `${x.driver}\0${x.command}`)) {
    const name = `agent command ${u.command || "(none)"}`;
    const path = u.command ? findCommand(u.command, opts.path) : null;
    if (path) {
      found.set(u.command, path);
      add({ status: "ok", name, detail: `${u.driver} command found at ${path}` });
    } else {
      add({
        status: "problem",
        name,
        detail: u.command ? `${u.driver} command ${u.command} is not on PATH` : `driver ${u.driver} has no command`,
        fix: u.command ? `install ${u.command}, or set the full path to ${u.command} in the agent command` : `set command for the ${u.driver} agent`,
      });
    }
  }
  for (const u of unique(
    uses.filter((x) => x.driver === "claude-code"),
    (x) => `${x.command}\0${x.model ?? ""}`,
  )) {
    const name = loginName(u.command, u.model);
    const path = found.get(u.command);
    if (opts.offline) skip(name, "--offline");
    else if (!path) skip(name, `the agent command ${u.command} check failed`);
    else {
      opts.print(`info    calling claude (${u.command}${u.model ? `, model ${u.model}` : ""}) with a tiny prompt; this costs a few cents at most`);
      add(await livePrompt(u.command, path, u.model, opts.liveTimeoutMs ?? LIVE_TIMEOUT_MS));
    }
  }

  // Projects.
  let secrets: SecretProvider | null = null;
  let secretsError: string | null = null;
  try {
    secrets = (opts.secrets ?? secretProvider)(config);
  } catch (e) {
    secretsError = (e as Error).message;
  }
  for (const project of config.projects) {
    if (secrets) {
      const value = await secrets.get(project.id, project.token_secret).catch(() => undefined);
      if (value) secretValues.push(value);
      for (const r of await forgeChecks(project, secrets, opts, redact)) add(r);
    } else {
      add({ status: "problem", name: `project ${project.id}: forge token`, detail: `cannot open the secrets: ${secretsError}`, fix: tokenFix(project) });
      skip(`project ${project.id}: repo`, "the forge token check failed");
      skip(`project ${project.id}: trigger label`, "the forge token check failed");
      if (isOn("ticket_priority")) skip(`project ${project.id}: priority labels`, "the forge token check failed");
    }
    const clone = await checkClone(project);
    add(clone);
    if (clone.status === "problem") skip(`project ${project.id}: recipe`, "the clone check failed");
    else add(await checkRecipe(project));
  }

  if (config.sandbox === "docker") add(await checkDocker(opts.dockerCommand ?? "docker"));

  return finish(results, opts);
}

function finish(results: CheckResult[], opts: DoctorOptions): DoctorReport {
  opts.print(summaryLine(results));
  return { results, exitCode: results.some((r) => r.status === "problem") ? 1 : 0 };
}
