#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { existsSync, readFileSync } from "node:fs";
import { createInterface } from "node:readline/promises";
import { Command } from "commander";
import { parse as parseYaml } from "yaml";
import { collectBaseline, summarizeBaseline } from "./baseline.js";
import { runClean } from "./clean.js";
import { type Config, DEFAULT_CONFIG_PATH, EXAMPLE_CONFIG, loadConfig, type Project } from "./config.js";
import { Engine } from "./engine/engine.js";
import { runDoctor } from "./doctor.js";
import { applyFlags, isOn } from "./flags.js";
import { runInit } from "./init.js";
import { runSetup } from "./setup.js";
import { formatJobsJson, selectJobs } from "./jobs.js";
import { buildLedger } from "./ledger.js";
import { runFactory, startDashboard, startLocal } from "./local.js";
import { driverFactory, forgeFactory, makeSandbox, openStore, secretProvider } from "./runtime.js";
import { CodeplantServer } from "./server/server.js";
import {
  buildStatus,
  collectFactoryStatus,
  formatFactoryStatusJson,
  formatFactoryStatusText,
  formatStatusJson,
  formatStatusText,
} from "./status.js";
import { shouldSupervise, supervise } from "./supervise.js";
import { startUpdateCheck, wantsChecker } from "./update.js";

function findProject(config: Config, id: string | undefined): Project {
  if (!id) {
    if (config.projects.length === 1) return config.projects[0]!;
    throw new Error(`several projects configured; pass --project (${config.projects.map((p) => p.id).join(", ")})`);
  }
  const p = config.projects.find((x) => x.id === id);
  if (!p) throw new Error(`unknown project ${id}`);
  return p;
}

const program = new Command();
program
  .name("codeplant")
  .description("A quality-first, open-source AI software factory.")
  .option("-c, --config <path>", "config file", DEFAULT_CONFIG_PATH);

const config = () => loadConfig(program.opts<{ config: string }>().config);
const log = (m: string) => console.log(`${new Date().toISOString()} ${m}`);

async function makeEngine(cfg: Config, onEvent?: (jobId: string) => void) {
  const secrets = secretProvider(cfg);
  const forges = forgeFactory(secrets);
  await forges.prepare(cfg.projects);
  const store = await openStore(cfg);
  const engine = new Engine({
    config: cfg,
    store,
    forge: forges.forge,
    driver: driverFactory(),
    sandbox: await makeSandbox(cfg),
    secrets,
    log,
    onEvent,
  });
  return { engine, store, secrets, forges };
}

const RESTART_FLAG = ["--restart-on-update", "let station runs in progress finish, then restart on new code when the installed code changes"] as const;

/** With `--restart-on-update`, this process becomes the parent and runs the command in a child. */
async function superviseIfAsked(opts: { restartOnUpdate?: boolean }): Promise<boolean> {
  if (!shouldSupervise(opts)) return false;
  process.exitCode = await supervise({ log });
  return true;
}

program
  .command("run")
  .description("run the factory locally: poll the forge and advance jobs")
  .option("--once", "advance everything until idle, then exit")
  .option(...RESTART_FLAG)
  .action(async (opts: { once?: boolean; restartOnUpdate?: boolean }) => {
    if (!opts.once && (await superviseIfAsked(opts))) return;
    const cfg = config();
    const { engine, store } = await makeEngine(cfg);
    try {
      if (!opts.once && wantsChecker("run", opts)) {
        const exit = (code: number) => void store.close().finally(() => process.exit(code));
        startUpdateCheck({ command: "run", log, restartOnUpdate: !!opts.restartOnUpdate, exit, engine, dataDir: cfg.data_dir });
      }
      await runFactory({ config: cfg, engine, store, once: opts.once, log });
    } finally {
      await store.close();
    }
  });

program
  .command("start")
  .description("local mode in one process: run the factory and serve the dashboard (no auth, loopback only)")
  .option("--port <n>", "port (default from config)")
  .option("--host <host>", "bind address (default from config)")
  .option("--poll-interval <seconds>", "poll the forge every <seconds> (default from config)")
  .action(async (opts: { port?: string; host?: string; pollInterval?: string }) => {
    await startLocal({ config: config(), ...opts, build: makeEngine, log });
  });

program
  .command("serve")
  .description("run the team server: webhooks, scheduler, API and dashboard")
  .option("--port <n>", "port (default from config)")
  .option("--host <host>", "bind address (default from config)")
  .option(...RESTART_FLAG)
  .action(async (opts: { port?: string; host?: string; restartOnUpdate?: boolean }) => {
    if (await superviseIfAsked(opts)) return;
    const cfg = config();
    let server: CodeplantServer | null = null;
    const { engine, store, secrets } = await makeEngine(cfg, () => void server?.publish());
    const shutdown = async (code = 0) => {
      log("shutting down");
      await server!.stop();
      await store.close();
      process.exit(code);
    };
    const updateChecker = startUpdateCheck({ command: "serve", log, restartOnUpdate: !!opts.restartOnUpdate, exit: (c) => void shutdown(c), engine });
    server = new CodeplantServer({ config: cfg, store, engine, secrets, log, heartbeat: true, updateChecker });
    await server.start(opts.port ? Number(opts.port) : undefined, opts.host);
    process.on("SIGINT", () => void shutdown());
    process.on("SIGTERM", () => void shutdown());
  });

program
  .command("dashboard")
  .description("local mode: serve the dashboard on 127.0.0.1 (no auth) while `codeplant run` does the work")
  .option("--port <n>", "port", "7420")
  .option(...RESTART_FLAG)
  .action(async (opts: { port: string; restartOnUpdate?: boolean }) => {
    if (await superviseIfAsked(opts)) return;
    let closeStore: () => Promise<void> = async () => {};
    const exit = (code: number) => void closeStore().finally(() => process.exit(code));
    const updateChecker = startUpdateCheck({ command: "dashboard", log, restartOnUpdate: !!opts.restartOnUpdate, exit });
    const dashboard = await startDashboard({ config: config(), port: Number(opts.port), build: makeEngine, log, updateChecker });
    closeStore = () => dashboard.store.close();
  });

program
  .command("jobs")
  .description("list jobs")
  .option("--all", "include finished jobs")
  .option("--json", "print the jobs as a JSON array")
  .action(async (opts: { all?: boolean; json?: boolean }) => {
    const store = await openStore(config());
    const jobs = await selectJobs(store, opts);
    await store.close();
    if (opts.json) return void process.stdout.write(formatJobsJson(jobs));
    if (!jobs.length) return console.log("no jobs");
    console.table(
      jobs.map((j) => ({
        job: j.id,
        state: j.state,
        round: j.round,
        repairs: j.repair_attempts,
        cost: `$${j.cost_usd.toFixed(2)}`,
        escalation: j.escalation_reason ?? "",
        cr: j.cr_url ?? "",
        updated: j.updated_at,
      })),
    );
  });

program
  .command("status")
  .description("show what waits on you, what is in progress and what finished in the last 24 hours")
  .option("--json", "print the status as a JSON array")
  .action(async (opts: { json?: boolean }) => {
    const cfg = config();
    const store = await openStore(cfg);
    if (isOn("factory_activity")) {
      const now = new Date();
      const { view, projects } = await collectFactoryStatus(store, cfg.projects, now);
      await store.close();
      const mode = cfg.database_url ? "serve" : "local";
      process.stdout.write(opts.json ? formatFactoryStatusJson(view.factory, projects) : formatFactoryStatusText(view, projects, mode, now));
      return;
    }
    const jobs = await store.listJobs({ activeOnly: false });
    const latestStateTs = new Map<string, string>();
    for (const job of jobs) {
      const last = (await store.listEvents(job.id)).filter((e) => e.type === "state").at(-1);
      if (last) latestStateTs.set(job.id, last.ts);
    }
    await store.close();
    const status = buildStatus(cfg.projects, jobs, latestStateTs, new Date());
    process.stdout.write(opts.json ? formatStatusJson(status) : formatStatusText(status));
  });

program
  .command("clean")
  .description("remove worktrees, scratch directories and branches of finished jobs, and orphan directories")
  .option("--dry-run", "print what clean would remove and change nothing")
  .action(async (opts: { dryRun?: boolean }) => {
    const cfg = config();
    const store = await openStore(cfg);
    try {
      process.exitCode = await runClean({
        config: cfg,
        store,
        dryRun: opts.dryRun,
        print: (line) => console.log(line),
        log: (m) => console.error(m),
      });
    } finally {
      await store.close();
    }
  });

program
  .command("events <job>")
  .description("show a job's event log")
  .action(async (jobId: string) => {
    const store = await openStore(config());
    for (const e of await store.listEvents(jobId)) console.log(`${e.ts}  ${e.type.padEnd(16)} ${JSON.stringify(e.data)}`);
    await store.close();
  });

const baseline = program.command("baseline").description("human-baseline collection for the quality ledger");
baseline
  .command("collect")
  .description("record merged change requests and reverts since a date")
  .option("-p, --project <id>", "project id")
  .requiredOption("--since <date>", "ISO date, e.g. 2026-11-01")
  .action(async (opts: { project?: string; since: string }) => {
    const cfg = config();
    const project = findProject(cfg, opts.project);
    const since = new Date(opts.since);
    if (Number.isNaN(since.getTime())) throw new Error(`invalid --since ${opts.since}`);
    const forges = forgeFactory(secretProvider(cfg));
    await forges.prepare([project]);
    const store = await openStore(cfg);
    const n = await collectBaseline(project, forges.forge(project), store, since);
    await store.close();
    console.log(`recorded ${n} merged change request(s) for ${project.id}`);
  });
baseline
  .command("report")
  .description("revert rate for human vs factory change requests")
  .option("-p, --project <id>", "project id")
  .action(async (opts: { project?: string }) => {
    const cfg = config();
    const project = findProject(cfg, opts.project);
    const store = await openStore(cfg);
    const rows = summarizeBaseline(await store.listBaseline(project.id));
    await store.close();
    console.table(rows.map((r) => ({ ...r, revertRate: `${(r.revertRate * 100).toFixed(1)}%` })));
  });

program
  .command("ledger")
  .description("quality ledger: escapes per merged change request (factory vs human), causes and cost")
  .option("-p, --project <id>", "project id")
  .option("--json", "print JSON")
  .action(async (opts: { project?: string; json?: boolean }) => {
    const cfg = config();
    const project = findProject(cfg, opts.project);
    const store = await openStore(cfg);
    const ledger = buildLedger(
      await store.listBaseline(project.id),
      await store.listAttributions(project.id),
      await store.listJobs({ projectId: project.id }),
    );
    await store.close();
    if (opts.json) return console.log(JSON.stringify(ledger, null, 2));
    console.table(ledger.groups.map((g) => ({ ...g, escapeRate: `${(g.escapeRate * 100).toFixed(1)}%` })));
    console.log("causes (factory, confirmed):", ledger.causes);
    console.log("pending attributions:", ledger.pendingAttributions);
    console.log("factory:", ledger.factory);
  });

program
  .command("init")
  .description("draft .codeplant/recipe.yml and knowledge for a repo, and open a change request")
  .option("-p, --project <id>", "project id")
  .action(async (opts: { project?: string }) => {
    const cfg = config();
    const project = findProject(cfg, opts.project);
    const forges = forgeFactory(secretProvider(cfg));
    await forges.prepare([project]);
    const result = await runInit({ project, forge: forges.forge(project), driver: driverFactory()(project, "init"), dataDir: cfg.data_dir, log });
    if ("errors" in result) {
      console.error(`init output was rejected:\n  ${result.errors.join("\n  ")}`);
      process.exitCode = 1;
    } else console.log(`opened ${result.url}`);
  });

const secrets = program.command("secrets").description("manage per-project secrets (encrypted file provider)");
secrets
  .command("set <name>")
  .description("store a secret; the value is read from stdin")
  .option("-p, --project <id>", "project id (omit for server-wide secrets)")
  .action(async (name: string, opts: { project?: string }) => {
    const provider = secretProvider(config());
    if (!provider.set) throw new Error("the secret provider is read-only: set CODEPLANT_MASTER_KEY and use secrets.provider: file");
    const rl = createInterface({ input: process.stdin, terminal: false });
    let value = "";
    for await (const line of rl) value += (value ? "\n" : "") + line;
    if (!value) throw new Error("empty value on stdin");
    await provider.set(opts.project ?? null, name, value);
    console.error(`stored ${opts.project ? `${opts.project}/` : ""}${name}`);
  });
secrets
  .command("list")
  .description("list stored secret names (never values)")
  .option("-p, --project <id>", "project id")
  .action(async (opts: { project?: string }) => {
    const provider = secretProvider(config());
    if (!provider.list) throw new Error("the secret provider cannot list secrets");
    for (const n of await provider.list(opts.project ?? null)) console.log(n);
  });

program
  .command("doctor")
  .description("check the local setup: node, git, config, agents, forge access, clones, recipes and docker")
  .option("--offline", "skip the live agent prompt and the forge checks")
  .action(async (opts: { offline?: boolean }) => {
    const report = await runDoctor({
      configPath: program.opts<{ config: string }>().config,
      offline: opts.offline,
      print: (line) => console.log(line),
    });
    process.exitCode = report.exitCode;
  });

preloadFlags();
if (isOn("setup_command")) {
  program
    .command("setup")
    .description("ask a few questions and add or update a project in the config")
    .option("-y, --yes", "do not ask; use the options and the defaults")
    .option("--update", "with --yes: change a project that exists already")
    .option("--offline", "skip the live agent prompt and the forge checks of doctor")
    .option("--project-id <id>", "project id")
    .option("--forge <forge>", "github or gitlab")
    .option("--gitlab-url <url>", "GitLab base URL")
    .option("--repo <repo>", "owner/name (GitLab: group/subgroup/name)")
    .option("--base-branch <branch>", "base branch")
    .option("--path <path>", "local path of the clone")
    .option("--clone", "with --yes: clone the repo when the local path does not exist")
    .option("--clone-url <url>", "the URL to clone from (default: the HTTPS URL of the repo)")
    .option("--token-stdin", "read the forge token from stdin and store it with codeplant secrets")
    .option("--trigger-allowlist <logins>", "comma-separated logins")
    .option("--approvers <logins>", "comma-separated logins")
    .option("--driver <driver>", "claude-code, codex or acp")
    .option("--agent-command <command>", "the agent command")
    .action(async (opts: Record<string, string | boolean | undefined>) => {
      const configPath = program.opts<{ config: string }>().config;
      const str = (k: string) => (typeof opts[k] === "string" ? (opts[k] as string) : undefined);
      const result = await runSetup({
        configPath,
        yes: opts.yes === true,
        update: opts.update === true,
        offline: opts.offline === true,
        projectId: str("projectId"),
        forge: str("forge"),
        gitlabUrl: str("gitlabUrl"),
        repo: str("repo"),
        baseBranch: str("baseBranch"),
        localPath: str("path"),
        clone: opts.clone === true,
        cloneUrl: str("cloneUrl"),
        tokenStdin: opts.tokenStdin === true,
        triggerAllowlist: str("triggerAllowlist"),
        approvers: str("approvers"),
        driver: str("driver"),
        agentCommand: str("agentCommand"),
        input: opts.yes === true && opts.tokenStdin !== true ? undefined : process.stdin,
        output: process.stdout,
      });
      process.exitCode = result.exitCode;
    });
}

program
  .command("config")
  .description("configuration helpers")
  .command("example")
  .description("print an example config")
  .action(() => {
    process.stdout.write(EXAMPLE_CONFIG);
  });

/** Turn on the flags of the --config file (or the default config) before the commands are registered. */
function preloadFlags(): void {
  const argv = process.argv.slice(2);
  let path = DEFAULT_CONFIG_PATH;
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if ((a === "-c" || a === "--config") && argv[i + 1]) path = argv[i + 1]!;
    else if (a.startsWith("--config=")) path = a.slice("--config=".length);
  }
  if (!existsSync(path)) return;
  try {
    const data = parseYaml(readFileSync(path, "utf8")) as { flags?: unknown } | null;
    if (Array.isArray(data?.flags)) applyFlags(data.flags.filter((f): f is string => typeof f === "string"));
  } catch {
    // loadConfig reports a broken config when a command reads it
  }
}

program.parseAsync().catch((e: unknown) => {
  console.error(`codeplant: ${(e as Error).message}`);
  process.exitCode = 1;
});
