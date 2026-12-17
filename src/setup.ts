import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { createInterface, type Interface } from "node:readline/promises";
import type { Readable, Writable } from "node:stream";
import { type Document, isMap, isSeq, parseDocument, parse as parseYaml } from "yaml";
import { type Config, expandHome, loadConfig, parseConfig, type Project, ProjectSchema } from "./config.js";
import { checkClone, findCommand, runDoctor } from "./doctor.js";
import { isOn } from "./flags.js";
import type { Forge } from "./forge/types.js";
import { cloneUrl } from "./forge/urls.js";
import { PRIORITY_LABELS } from "./priority.js";
import { forgeFactory, secretProvider } from "./runtime.js";
import type { SecretProvider } from "./secrets.js";
import { exec } from "./util/exec.js";

/**
 * `codeplant setup`: ask a few questions, find good defaults, and add or
 * update one project in the config file. Every write shows a diff first and keeps a .bak copy.
 * Streams, PATH and the forge are injectable, so tests run without a terminal.
 */

export interface SetupOptions {
  configPath: string;
  yes?: boolean;
  update?: boolean;
  offline?: boolean;
  /** Stop after the config write: store no token, create no label and run no doctor. */
  writeOnly?: boolean;
  projectId?: string;
  /**
   * The forge kind ("github" or "gitlab", the --forge option), or, as in runDoctor, a function
   * that opens the forge of a project. A function gives no forge kind.
   */
  forge?: string | ForgeOpener;
  gitlabUrl?: string;
  repo?: string;
  baseBranch?: string;
  /** The local path of the clone (the --path option). */
  localPath?: string;
  /** With --yes: clone the repo when the local path does not exist. */
  clone?: boolean;
  /** The URL to clone from. Default: the HTTPS URL of the repo. */
  cloneUrl?: string;
  /** Read the forge token from all of `input`, as `codeplant secrets set` does. */
  tokenStdin?: boolean;
  triggerAllowlist?: string;
  approvers?: string;
  driver?: string;
  agentCommand?: string;
  /** Answers for the questions (not read with --yes), or the token with tokenStdin. */
  input?: Readable;
  output: Writable;
  /** PATH for the claude and codex lookup, as in runDoctor. */
  path?: string;
  /** Opens the forge of a project, for the token user lookup. Default: `forge` when it is a function, else the real forge. */
  openForge?: (project: Project) => Promise<Forge>;
  /**
   * The secret provider for the forge token and doctor. Default: the provider of the config.
   * Every caller gets the token, label and doctor steps unless it sets `writeOnly`.
   */
  secrets?: (config: Config) => SecretProvider;
}

export type ForgeOpener = (project: Project, secrets: SecretProvider) => Promise<Forge>;

async function realForge(project: Project, secrets: SecretProvider): Promise<Forge> {
  const forges = forgeFactory(secrets);
  await forges.prepare([project]);
  return forges.forge(project);
}

/** Opens the forge of a project with the options of runSetup. */
function forgeOpener(opts: SetupOptions): (project: Project) => Promise<Forge> {
  if (opts.openForge) return opts.openForge;
  const open = typeof opts.forge === "function" ? opts.forge : realForge;
  return async (project) => {
    const config = existsSync(opts.configPath) ? loadConfig(opts.configPath) : parseConfig({ projects: [project] });
    return open(project, (opts.secrets ?? secretProvider)(config));
  };
}

export interface SetupResult {
  exitCode: 0 | 1;
  /** True when setup wrote the config file. */
  written: boolean;
}

/** Fixed colour (hex, no "#") and description of the trigger label that setup creates. */
export const LABEL_COLOR = "0e8a16";
export const LABEL_DESCRIPTION = "codeplant: start work on this ticket";
/** Flag `ticket_priority`: the color and the descriptions of the priority labels. */
export const PRIORITY_LABEL_COLOR = "d93f0b";
export const PRIORITY_LABEL_DESCRIPTIONS: Readonly<Record<string, string>> = {
  "codeplant:p0": "codeplant priority p0: urgent, start first",
  "codeplant:p1": "codeplant priority p1: high",
  "codeplant:p2": "codeplant priority p2: normal (no label gives p2)",
  "codeplant:p3": "codeplant priority p3: low, start last",
};

export const DRIVERS = ["claude-code", "codex", "acp"] as const;
const FORGES = ["github", "gitlab"] as const;
const PROJECT_ID = /^[a-z0-9][a-z0-9-]*$/;
const REPO = /^[^/\s]+(\/[^/\s]+)+$/;

// ---- defaults ----

/** The last part of the repo name, in lowercase with dashes. */
export function projectIdFor(repo: string): string {
  const name = repo.split("/").at(-1) ?? "";
  return name
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

/** The default branch of the clone's remote (<remote>/HEAD), or null. */
export async function detectBaseBranch(localPath: string, remote = "origin"): Promise<string | null> {
  try {
    const r = await exec("git", ["symbolic-ref", "--short", `refs/remotes/${remote}/HEAD`], { cwd: localPath });
    const ref = r.stdout.trim();
    if (r.code !== 0 || !ref) return null;
    return ref.startsWith(`${remote}/`) ? ref.slice(remote.length + 1) : ref;
  } catch {
    return null;
  }
}

/** claude-code when claude is on PATH, else codex when codex is, else null. */
export function detectDriver(path: string | undefined): "claude-code" | "codex" | null {
  if (findCommand("claude", path)) return "claude-code";
  if (findCommand("codex", path)) return "codex";
  return null;
}

// ---- config edit ----

type Raw = Record<string, unknown>;

function rawProjects(doc: Document): Raw[] {
  const js = doc.toJS() as { projects?: unknown } | null;
  return Array.isArray(js?.projects) ? (js.projects as Raw[]) : [];
}

export interface Answers {
  id: string;
  forge: "github" | "gitlab";
  gitlab_base_url?: string;
  repo: string;
  local_path: string;
  base_branch: string;
  trigger_allowlist: string[];
  approvers: string[];
  driver: (typeof DRIVERS)[number];
  command?: string;
}

/** Set only the asked fields of the project with this id, or add a new project at the end. */
export function editConfig(doc: Document, a: Answers): void {
  if (!isMap(doc.contents)) doc.contents = doc.createNode({}) as typeof doc.contents;
  const index = rawProjects(doc).findIndex((p) => p.id === a.id);
  const flowList = (items: string[]) => doc.createNode(items, { flow: true });
  if (index < 0) {
    const project: Raw = { id: a.id, forge: a.forge };
    if (a.gitlab_base_url) project.gitlab_base_url = a.gitlab_base_url;
    Object.assign(project, { repo: a.repo, local_path: a.local_path, base_branch: a.base_branch });
    project.trigger_allowlist = flowList(a.trigger_allowlist);
    project.approvers = flowList(a.approvers);
    project.agent = doc.createNode(a.command ? { driver: a.driver, command: a.command } : { driver: a.driver }, { flow: true });
    const node = doc.createNode(project);
    const projects = doc.get("projects");
    if (isSeq(projects)) projects.add(node);
    else doc.set("projects", doc.createNode([node]));
    return;
  }
  const current = rawProjects(doc)[index]!;
  const agent = (current.agent ?? {}) as Raw;
  const set = (path: string[], old: unknown, value: unknown, flow = false) => {
    if (value === undefined || JSON.stringify(old) === JSON.stringify(value)) return;
    doc.setIn(["projects", index, ...path], flow ? doc.createNode(value, { flow: true }) : value);
  };
  set(["forge"], current.forge ?? "github", a.forge);
  set(["gitlab_base_url"], current.gitlab_base_url, a.gitlab_base_url);
  set(["repo"], current.repo, a.repo);
  set(["local_path"], current.local_path, a.local_path);
  set(["base_branch"], current.base_branch ?? "main", a.base_branch);
  set(["trigger_allowlist"], current.trigger_allowlist, a.trigger_allowlist, true);
  set(["approvers"], current.approvers, a.approvers, true);
  set(["agent", "driver"], agent.driver ?? "claude-code", a.driver);
  set(["agent", "command"], agent.command, a.command);
}

// ---- diff ----

/** A line diff of two texts (LCS): changed lines with "-" or "+", unchanged lines with two spaces. */
export function lineDiff(before: string, after: string): string[] {
  const a = before ? before.replace(/\n$/, "").split("\n") : [];
  const b = after ? after.replace(/\n$/, "").split("\n") : [];
  const lcs: number[][] = Array.from({ length: a.length + 1 }, () => new Array<number>(b.length + 1).fill(0));
  for (let i = a.length - 1; i >= 0; i--) {
    for (let j = b.length - 1; j >= 0; j--) {
      lcs[i]![j] = a[i] === b[j] ? lcs[i + 1]![j + 1]! + 1 : Math.max(lcs[i + 1]![j]!, lcs[i]![j + 1]!);
    }
  }
  const out: string[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      out.push(`  ${a[i]}`);
      i++;
      j++;
    } else if (lcs[i + 1]![j]! >= lcs[i]![j + 1]!) out.push(`- ${a[i++]}`);
    else out.push(`+ ${b[j++]}`);
  }
  while (i < a.length) out.push(`- ${a[i++]}`);
  while (j < b.length) out.push(`+ ${b[j++]}`);
  return out;
}

/**
 * The yaml library re-renders a whole file (for example `[a]` becomes `[ a ]`). Apply only the
 * lines that the edit changed to the original text, so all other lines stay exactly as they were.
 * `base` is the rendered file before the edit, `edited` after it.
 * The rendering can also differ from the original in more than format (for example, it adds a
 * blank line before a comment at the end of the file). Where original and base differ, keep the
 * original lines unless the edit touches that region.
 */
export function keepFormat(original: string, base: string, edited: string): string {
  const old = original ? original.replace(/\n$/, "").split("\n") : [];
  const baseLines = base ? base.replace(/\n$/, "").split("\n") : [];
  // The edit as seen from the base: deleted base lines, and new lines before base line k.
  const deleted = new Array<boolean>(baseLines.length).fill(false);
  const inserts: string[][] = Array.from({ length: baseLines.length + 1 }, () => []);
  let k = 0;
  for (const op of lineDiff(base, edited)) {
    if (op.startsWith("+ ")) inserts[k]!.push(op.slice(2));
    else deleted[k++] = op.startsWith("- ");
  }
  const out: string[] = [];
  const ops = lineDiff(original, base);
  let i = 0;
  k = 0;
  let at = 0;
  while (at < ops.length) {
    if (ops[at]!.startsWith("  ")) {
      out.push(...inserts[k]!);
      if (!deleted[k]) out.push(old[i]!);
      i++;
      k++;
      at++;
      continue;
    }
    // A region where original and base differ: old lines [i, i2) and base lines [k, k2).
    let i2 = i;
    let k2 = k;
    while (at < ops.length && !ops[at]!.startsWith("  ")) {
      if (ops[at]!.startsWith("- ")) i2++;
      else k2++;
      at++;
    }
    // The edit changes this region only if it deletes a base line in it. Otherwise keep the old
    // lines, and put new lines from inside the region after them.
    const touched = deleted.slice(k, k2).includes(true);
    out.push(...inserts[k]!);
    if (!touched) {
      out.push(...old.slice(i, i2));
      for (let b = k + 1; b < k2; b++) out.push(...inserts[b]!);
    } else {
      for (let b = k; b < k2; b++) {
        if (b > k) out.push(...inserts[b]!);
        // A blank line that only the rendering has is not part of the original file.
        if (!deleted[b] && baseLines[b]!.trim()) out.push(baseLines[b]!);
      }
    }
    i = i2;
    k = k2;
  }
  out.push(...inserts[k]!);
  return out.length ? `${out.join("\n")}\n` : "";
}

// ---- the questions ----

class Abort extends Error {}

interface AskSpec {
  question: string;
  default?: string;
  /** The option that gives this value with --yes. Present only for a required value. */
  option?: string;
  /** Returns an error text for an invalid value. */
  validate?: (value: string) => string | null;
  /** An empty answer is a valid answer. */
  optional?: boolean;
}

function splitList(value: string): string[] {
  return value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
}

export async function runSetup(opts: SetupOptions): Promise<SetupResult> {
  const say = (line: string) => void opts.output.write(`${line}\n`);
  const forgeKind = typeof opts.forge === "string" ? opts.forge : undefined;
  const openForge = forgeOpener(opts);
  const missing: string[] = [];
  const invalid: string[] = [];
  let rl: Interface | null = null;
  let lines: AsyncIterator<string> | null = null;

  const readLine = async (prompt: string): Promise<string | null> => {
    if (!rl) {
      if (!opts.input) throw new Abort("no input for the questions: pass --yes and the options");
      rl = createInterface({ input: opts.input, terminal: false });
      lines = rl[Symbol.asyncIterator]();
    }
    opts.output.write(prompt);
    const next = await lines!.next();
    if (next.done) return null;
    return next.value.trim();
  };

  const ask = async (spec: AskSpec): Promise<string> => {
    if (opts.yes) {
      const value = spec.default ?? "";
      if (!value && spec.option) missing.push(spec.option);
      else if (value && spec.validate) {
        const error = spec.validate(value);
        if (error) invalid.push(error);
      }
      return value;
    }
    for (;;) {
      const answer = await readLine(`${spec.question}${spec.default ? ` [${spec.default}]` : ""}: `);
      const value = answer || spec.default || "";
      if (!value && !spec.optional) {
        if (answer === null) throw new Abort(`the input ended before an answer to "${spec.question}"`);
        say("an answer is required");
        continue;
      }
      const error = value && spec.validate ? spec.validate(value) : null;
      if (!error) return value;
      if (answer === null) throw new Abort(error);
      say(error);
    }
  };

  const fail = (message: string): SetupResult => {
    say(message);
    return { exitCode: 1, written: false };
  };

  /** All remaining lines of the input, joined with newlines, as `codeplant secrets set` reads stdin. */
  const readAll = async (): Promise<string> => {
    if (!lines) {
      if (!opts.input) return "";
      rl = createInterface({ input: opts.input, terminal: false });
      lines = rl[Symbol.asyncIterator]();
    }
    let value = "";
    for (let next = await lines.next(); !next.done; next = await lines.next()) value += (value ? "\n" : "") + next.value;
    return value;
  };

  const storeToken = async (project: Project, config: Config): Promise<void> => {
    const setCommand = `codeplant secrets set --project ${project.id} ${project.token_secret}`;
    const sources = project.forge === "gitlab" ? "the GITLAB_TOKEN environment variable" : "gh auth login, or the GITHUB_TOKEN or GH_TOKEN environment variable";
    let provider: SecretProvider;
    try {
      provider = (opts.secrets ?? secretProvider)(config);
    } catch (e) {
      say(`cannot open the secrets: ${(e as Error).message}. Setup stored no forge token.`);
      return;
    }
    if (!provider.set) {
      say("setup stored no forge token: the secret provider cannot store values.");
      say("To store the token, set a master key that you keep safe, use secrets.provider: file, and pipe the token into the secrets command:");
      say("  export CODEPLANT_MASTER_KEY=<your master key>");
      say(`  ${setCommand}`);
      say(`Other token sources: ${sources}.`);
      return;
    }
    let token: string;
    if (opts.tokenStdin) token = (await readAll()).trim();
    else if (opts.yes) {
      say(`setup stored no forge token. Pass --token-stdin, or run: ${setCommand}`);
      return;
    } else token = (await readLine("forge token (Enter to skip): ")) ?? "";
    if (!token) {
      say(`setup stored no forge token. To store it later, run: ${setCommand}`);
      return;
    }
    try {
      await provider.set(project.id, project.token_secret, token);
      say(`stored the forge token as ${project.id}/${project.token_secret}`);
    } catch (e) {
      say(`cannot store the forge token: ${(e as Error).message}`);
    }
  };

  const createTriggerLabel = async (project: Project): Promise<void> => {
    const label = project.trigger_label;
    try {
      const forge = await openForge(project);
      if (await forge.labelExists(label)) {
        say(`the label "${label}" exists in ${project.repo}`);
        return;
      }
      await forge.createLabel(label, { color: LABEL_COLOR, description: LABEL_DESCRIPTION });
      say(`created the label "${label}" in ${project.repo}`);
    } catch (e) {
      say(`cannot create label "${label}" in ${project.repo}: ${(e as Error).message}`);
    }
  };

  /** Flag `ticket_priority`: create each missing priority label, and never create an existing one again (D11). */
  const createPriorityLabels = async (project: Project): Promise<void> => {
    let forge: Forge | null = null;
    for (const label of PRIORITY_LABELS) {
      try {
        forge ??= await openForge(project);
        if (await forge.labelExists(label)) {
          say(`the label "${label}" exists in ${project.repo}`);
          continue;
        }
        await forge.createLabel(label, { color: PRIORITY_LABEL_COLOR, description: PRIORITY_LABEL_DESCRIPTIONS[label] ?? label });
        say(`created the label "${label}" in ${project.repo}`);
      } catch (e) {
        say(`cannot create label "${label}" in ${project.repo}: ${(e as Error).message}`);
      }
    }
  };

  const doctorForge: ForgeOpener | undefined = opts.openForge
    ? (project) => opts.openForge!(project)
    : typeof opts.forge === "function"
      ? opts.forge
      : undefined;

  try {
    const configPath = opts.configPath;
    const oldText = existsSync(configPath) ? readFileSync(configPath, "utf8") : null;
    const doc = parseDocument(oldText ?? "");
    if (doc.errors.length) return fail(`cannot parse ${configPath}: ${doc.errors[0]!.message}`);
    const projects = rawProjects(doc);
    const byId = (id: string | undefined) => (id ? projects.find((p) => p.id === id) : undefined);

    // 1. Repo and project id.
    const repo = await ask({
      question: "repo (owner/name)",
      default: opts.repo ?? (byId(opts.projectId)?.repo as string | undefined),
      option: "--repo",
      validate: (v) => (REPO.test(v) ? null : `repo "${v}" must be owner/name (GitLab: group/subgroup/name)`),
    });
    const name = repo.split("/").at(-1) ?? "";
    const id = await ask({
      question: "project id",
      default: opts.projectId ?? (repo ? projectIdFor(repo) || undefined : undefined),
      option: "--project-id",
      validate: (v) => (PROJECT_ID.test(v) ? null : `project id "${v}" must use lowercase letters, digits and dashes`),
    });
    const existing = byId(id);
    if (existing && opts.yes && !opts.update) {
      return fail(`project ${id} exists in ${configPath}. Pass --update to change it, or pass another --project-id.`);
    }
    const existingAgent = (existing?.agent ?? {}) as Raw;

    // 2. Forge.
    const forge = (await ask({
      question: "forge (github or gitlab)",
      default: forgeKind ?? (existing?.forge as string | undefined) ?? "github",
      validate: (v) => ((FORGES as readonly string[]).includes(v) ? null : `forge "${v}" must be github or gitlab`),
    })) as Answers["forge"];
    const gitlabUrl =
      forge === "gitlab"
        ? await ask({
            question: "GitLab base URL",
            default: opts.gitlabUrl ?? (existing?.gitlab_base_url as string | undefined) ?? ProjectSchema.shape.gitlab_base_url.parse(undefined),
            validate: (v) => (URL.canParse(v) ? null : `GitLab base URL "${v}" is not a URL`),
          })
        : undefined;

    const projectFor = (localPath: string): Project | null => {
      const parsed = ProjectSchema.safeParse({
        id: id || "setup",
        repo,
        forge,
        gitlab_base_url: gitlabUrl,
        local_path: resolve(expandHome(localPath || ".")),
        remote: existing?.remote,
        trigger_label: existing?.trigger_label,
        token_secret: existing?.token_secret,
        trigger_allowlist: ["-"],
        approvers: ["-"],
      });
      return parsed.success ? parsed.data : null;
    };

    // 3. Local path: an existing path must be a clone of the repo.
    let localPath = "";
    let pathDefault = opts.localPath ?? (existing?.local_path as string | undefined) ?? (name ? `~/projects/${name}` : undefined);
    for (;;) {
      localPath = await ask({ question: "local path of the clone", default: pathDefault, option: "--path" });
      const project = localPath ? projectFor(localPath) : null;
      if (!project) break;
      if (!existsSync(project.local_path)) {
        const url = opts.cloneUrl ?? cloneUrl(project);
        let clone: boolean;
        if (opts.yes) {
          clone = opts.clone === true;
          if (!clone) say(`${localPath} does not exist. Pass --clone to clone ${url} there, or clone ${repo} there before you run codeplant.`);
        } else {
          const answer = ((await readLine(`clone ${url} to ${localPath}? [Y/n]: `)) ?? "").toLowerCase();
          clone = answer === "" || answer === "y" || answer === "yes";
          if (!clone) say(`${localPath} does not exist. Clone ${repo} there before you run codeplant.`);
        }
        // After a clone, doctor checks the clone; setup does not check it again.
        if (clone) {
          mkdirSync(dirname(project.local_path), { recursive: true });
          say(`cloning ${url} to ${localPath}`);
          const r = await exec("git", ["clone", "--", url, project.local_path], { cwd: dirname(project.local_path) });
          if (r.code !== 0) return fail(`git clone failed: ${(r.stderr || r.stdout).trim()}\nSetup wrote nothing.`);
        }
        break;
      }
      const clone = await checkClone(project);
      if (clone.status === "ok") break;
      const message = `${localPath} is not a clone of ${repo}: ${clone.detail}`;
      if (opts.yes) return fail(message);
      say(message);
      pathDefault = undefined;
    }

    // 4. Base branch.
    const project = localPath ? projectFor(localPath) : null;
    const headBranch = project && existsSync(project.local_path) ? await detectBaseBranch(project.local_path, project.remote) : null;
    const baseBranch = await ask({
      question: "base branch",
      default: opts.baseBranch ?? (existing?.base_branch as string | undefined) ?? headBranch ?? "main",
    });

    // 5. Logins: the token user is the default.
    let user: string | null = null;
    if (project && repo && !invalid.length) {
      try {
        user = await (await openForge(project)).currentUser();
      } catch (e) {
        say(`cannot find the forge user of the token: ${(e as Error).message}`);
      }
    }
    const listDefault = (option: string | undefined, current: unknown) =>
      option ?? (Array.isArray(current) ? current.join(",") : undefined) ?? user ?? undefined;
    const trigger = splitList(
      await ask({
        question: "trigger allowlist (comma-separated logins)",
        default: listDefault(opts.triggerAllowlist, existing?.trigger_allowlist),
        option: "--trigger-allowlist",
      }),
    );
    const approvers = splitList(
      await ask({ question: "approvers (comma-separated logins)", default: listDefault(opts.approvers, existing?.approvers), option: "--approvers" }),
    );

    // 6. Agent.
    const detected = detectDriver(opts.path);
    const driver = (await ask({
      question: "agent driver (claude-code, codex or acp)",
      default: opts.driver ?? (existingAgent.driver as string | undefined) ?? detected ?? "claude-code",
      validate: (v) => ((DRIVERS as readonly string[]).includes(v) ? null : `driver "${v}" must be claude-code, codex or acp`),
    })) as Answers["driver"];
    const command =
      (await ask({
        question: "agent command (Enter for the driver default)",
        default: opts.agentCommand ?? (existingAgent.command as string | undefined),
        option: driver === "acp" ? "--agent-command" : undefined,
        optional: driver !== "acp",
      })) || undefined;
    if (!detected && !opts.driver && !existingAgent.driver) {
      say("warning: neither claude nor codex is on PATH. Setup writes the claude-code driver; install an agent CLI, then run codeplant doctor.");
    }

    if (missing.length) {
      return fail(`missing value(s): ${[...new Set(missing)].join(", ")}. Pass these options with --yes. Setup wrote nothing.`);
    }
    if (invalid.length) return fail(`${invalid.join("\n")}\nSetup wrote nothing.`);

    // 7. Edit, validate, diff, confirm, back up and write.
    const baseText = doc.toString();
    editConfig(doc, {
      id,
      forge,
      gitlab_base_url: gitlabUrl,
      repo,
      local_path: localPath,
      base_branch: baseBranch,
      trigger_allowlist: trigger,
      approvers,
      driver,
      command,
    });
    const newText = keepFormat(oldText ?? "", baseText, doc.toString());
    try {
      parseConfig(parseYaml(newText));
    } catch (e) {
      return fail(`${(e as Error).message}\nSetup wrote nothing.`);
    }
    let written = false;
    if (newText === oldText) {
      say(`${configPath} already has these values; nothing to write.`);
    } else {
      say(`changes to ${configPath}:`);
      for (const line of lineDiff(oldText ?? "", newText)) if (!line.startsWith("  ")) say(line);
      if (!opts.yes) {
        const answer = ((await readLine(`write ${configPath}? [y/N]: `)) ?? "").toLowerCase();
        if (answer !== "y" && answer !== "yes") {
          say("setup wrote nothing.");
          return { exitCode: 0, written: false };
        }
      }
      mkdirSync(dirname(configPath), { recursive: true });
      if (oldText !== null) copyFileSync(configPath, `${configPath}.bak`);
      writeFileSync(configPath, newText);
      written = true;
      say(`wrote ${configPath}${oldText !== null ? ` (the old file is in ${configPath}.bak)` : ""}`);
    }

    // 8. Store the token, create the trigger label and run doctor (D6).
    if (opts.writeOnly) return { exitCode: 0, written };
    const config = loadConfig(configPath);
    const saved = config.projects.find((p) => p.id === id);
    if (saved) {
      await storeToken(saved, config);
      await createTriggerLabel(saved);
      if (isOn("ticket_priority")) await createPriorityLabels(saved);
    }
    const report = await runDoctor({
      configPath,
      offline: opts.offline,
      path: opts.path,
      secrets: opts.secrets,
      forge: doctorForge,
      print: say,
    });
    return { exitCode: report.exitCode, written };
  } catch (e) {
    if (e instanceof Abort) return fail(e.message);
    throw e;
  } finally {
    (rl as Interface | null)?.close();
  }
}
