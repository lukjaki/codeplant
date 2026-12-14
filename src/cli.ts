#!/usr/bin/env -S node --disable-warning=ExperimentalWarning
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { Command } from "commander";
import { collectBaseline, summarizeBaseline } from "./baseline.js";
import { type Config, DEFAULT_CONFIG_PATH, EXAMPLE_CONFIG, loadConfig, type Project } from "./config.js";
import { ClaudeCodeDriver } from "./drivers/claude-code.js";
import { Engine } from "./engine.js";
import { GitHubForge, resolveGitHubToken } from "./forge/github.js";
import type { Forge } from "./forge/types.js";
import { Store } from "./store.js";

function openStore(config: Config): Store {
  return new Store(join(config.data_dir, "codeplant.db"));
}

function forgeFactory(): (project: Project) => Forge {
  const cache = new Map<string, Forge>();
  let token: string | undefined;
  return (project) => {
    let forge = cache.get(project.id);
    if (!forge) {
      token ??= resolveGitHubToken();
      forge = GitHubForge.fromToken(project.repo, token);
      cache.set(project.id, forge);
    }
    return forge;
  };
}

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

program
  .command("run")
  .description("run the factory locally: poll the forge and advance jobs")
  .option("--once", "advance everything until idle, then exit")
  .action(async (opts: { once?: boolean }) => {
    const config = loadConfig(program.opts<{ config: string }>().config);
    const store = openStore(config);
    const engine = new Engine({
      config,
      store,
      forge: forgeFactory(),
      driver: (p) =>
        new ClaudeCodeDriver({ command: p.agent.command, model: p.agent.model, implementAllowedTools: p.agent.implement_allowed_tools }),
      log: (m) => console.log(`${new Date().toISOString()} ${m}`),
    });
    if (opts.once) {
      await engine.runUntilIdle();
      return;
    }
    console.log(`codeplant: watching ${config.projects.map((p) => p.repo).join(", ")} every ${config.poll_interval_seconds}s`);
    for (;;) {
      await engine.runUntilIdle();
      await sleep(config.poll_interval_seconds * 1000);
    }
  });

program
  .command("jobs")
  .description("list jobs")
  .option("--all", "include finished jobs")
  .action((opts: { all?: boolean }) => {
    const store = openStore(loadConfig(program.opts<{ config: string }>().config));
    const jobs = store.listJobs({ activeOnly: !opts.all });
    if (!jobs.length) return console.log("no jobs");
    console.table(
      jobs.map((j) => ({
        job: j.id,
        state: j.state,
        round: j.round,
        repairs: j.repair_attempts,
        escalation: j.escalation_reason ?? "",
        cr: j.cr_url ?? "",
        updated: j.updated_at,
      })),
    );
  });

program
  .command("events <job>")
  .description("show a job's event log")
  .action((jobId: string) => {
    const store = openStore(loadConfig(program.opts<{ config: string }>().config));
    for (const e of store.listEvents(jobId)) console.log(`${e.ts}  ${e.type.padEnd(16)} ${JSON.stringify(e.data)}`);
  });

const baseline = program.command("baseline").description("human-baseline collection for the quality ledger");
baseline
  .command("collect")
  .description("record merged change requests and reverts since a date")
  .option("-p, --project <id>", "project id")
  .requiredOption("--since <date>", "ISO date, e.g. 2026-11-01")
  .action(async (opts: { project?: string; since: string }) => {
    const config = loadConfig(program.opts<{ config: string }>().config);
    const project = findProject(config, opts.project);
    const since = new Date(opts.since);
    if (Number.isNaN(since.getTime())) throw new Error(`invalid --since ${opts.since}`);
    const n = await collectBaseline(project, forgeFactory()(project), openStore(config), since);
    console.log(`recorded ${n} merged change request(s) for ${project.id}`);
  });
baseline
  .command("report")
  .description("revert rate for human vs factory change requests")
  .option("-p, --project <id>", "project id")
  .action((opts: { project?: string }) => {
    const config = loadConfig(program.opts<{ config: string }>().config);
    const project = findProject(config, opts.project);
    const rows = summarizeBaseline(openStore(config).listBaseline(project.id));
    console.table(rows.map((r) => ({ ...r, revertRate: `${(r.revertRate * 100).toFixed(1)}%` })));
  });

program
  .command("config")
  .description("configuration helpers")
  .command("example")
  .description("print an example config")
  .action(() => {
    process.stdout.write(EXAMPLE_CONFIG);
  });

program.parseAsync().catch((e: unknown) => {
  console.error(`codeplant: ${(e as Error).message}`);
  process.exitCode = 1;
});
