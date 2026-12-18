import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { checkClone, checkNodeVersion, type DoctorOptions, runDoctor } from "../src/doctor.js";
import { parseConfig } from "../src/config.js";
import { PRIORITY_LABELS } from "../src/priority.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, RECIPE, SAMPLE_REPO, tempDir, writeFiles } from "./helpers.js";

const OK_JSON = '{"type":"result","is_error":false,"result":"OK","total_cost_usd":0.001}';

function script(path: string, body: string): string {
  writeFileSync(path, `#!/bin/sh\n${body}\n`);
  chmodSync(path, 0o755);
  return path;
}

interface Setup {
  root: string;
  local: string;
  bin: string;
  claudeLog: string;
  forge: FakeForge;
  writeConfig: (yaml: string) => string;
  run: (extra?: Partial<DoctorOptions> & { configPath?: string }) => Promise<{ exitCode: number; lines: string[]; out: string; results: Awaited<ReturnType<typeof runDoctor>>["results"] }>;
}

/** A valid setup: a clone of acme/app with a valid recipe on origin/main, a claude stub and a good FakeForge. */
async function setup(opts: { agent?: string; extra?: string; claude?: string } = {}): Promise<Setup> {
  const root = tempDir("codeplant-doctor-");
  const { local } = await makeRepo(root, SAMPLE_REPO);
  await git(local, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  const bin = join(root, "bin");
  mkdirSync(bin);
  const claudeLog = join(root, "claude-calls.log");
  script(join(bin, "claude"), opts.claude ?? `printf '%s\\n' "$*" >> '${claudeLog}'\necho '${OK_JSON}'`);
  const forge = new FakeForge("acme/app");
  for (const l of PRIORITY_LABELS) forge.repoLabels.add(l);
  const writeConfig = (yaml: string) => {
    const path = join(root, "config.yml");
    writeFileSync(path, yaml);
    return path;
  };
  writeConfig(`data_dir: ${join(root, "data")}
${opts.extra ?? ""}
projects:
  - id: app
    repo: acme/app
    local_path: ${local}
    trigger_allowlist: [alice]
    approvers: [alice]
    agent: ${opts.agent ?? `{ driver: claude-code, command: claude }`}
`);
  const run: Setup["run"] = async (extra = {}) => {
    const lines: string[] = [];
    const report = await runDoctor({
      configPath: join(root, "config.yml"),
      print: (l) => lines.push(l),
      nodeVersion: "22.13.0",
      path: `${bin}:${process.env.PATH ?? ""}`,
      secrets: () => new EnvSecretProvider({}),
      forge: async () => forge,
      ...extra,
    });
    return { ...report, lines, out: lines.join("\n") };
  };
  return { root, local, bin, claudeLog, forge, writeConfig, run };
}

const checkLines = (lines: string[]) => lines.filter((l) => !l.startsWith("info") && !l.startsWith("summary") && !/^\s/.test(l));
const isCheck = (l: string, name: string) => l.slice(8).startsWith(`${name}:`);
const line = (lines: string[], name: string) => lines.find((l) => isCheck(l, name)) ?? "";
const fixAfter = (lines: string[], name: string) => {
  const i = lines.findIndex((l) => isCheck(l, name));
  return i >= 0 ? (lines[i + 1] ?? "") : "";
};
const claudeCalls = (s: Setup) => (existsSync(s.claudeLog) ? readFileSync(s.claudeLog, "utf8").trim().split("\n").filter(Boolean) : []);

describe("codeplant doctor", () => {
  it("AC-1 a fully valid setup prints only ok lines and a summary line, exit code 0", async () => {
    const s = await setup();
    const r = await s.run();
    const checks = checkLines(r.lines);
    expect(checks.length).toBeGreaterThan(8);
    for (const l of checks) expect(l).toMatch(/^ok /);
    expect(r.lines.at(-1)).toMatch(/^summary: \d+ ok, 0 warning\(s\), 0 problem\(s\)/);
    expect(r.exitCode).toBe(0);
    for (const n of ["node", "git", "config", "data_dir", "project app: forge token", "project app: repo", "project app: trigger label", "project app: clone", "project app: recipe"]) {
      expect(line(r.lines, n)).toMatch(/^ok /);
    }
  });

  it("AC-18 doctor gives the same result twice and does not call the new Forge methods", async () => {
    const off = await setup();
    const rOff = await off.run();
    const on = await setup();
    on.forge.tokenUser = null;
    on.forge.failCreateLabel = true;
    const rOn = await on.run();
    expect(rOn.exitCode).toBe(0);
    expect(rOn.exitCode).toBe(rOff.exitCode);
    expect(checkLines(rOn.lines).map((l) => l.split(":")[0])).toEqual(checkLines(rOff.lines).map((l) => l.split(":")[0]));
    expect(on.forge.accessCalls).toBe(off.forge.accessCalls);
    expect(on.forge.labelDescriptions.size).toBe(0);
  });

  it("AC-2 a missing or invalid config is a problem with a fix line, other checks are warnings, exit code 1", async () => {
    const s = await setup();
    for (const configPath of [join(s.root, "nope.yml"), s.writeConfig("projects: []\n")]) {
      const r = await s.run({ configPath });
      expect(line(r.lines, "config")).toMatch(/^problem /);
      expect(fixAfter(r.lines, "config")).toMatch(/^\s+fix: /);
      for (const n of ["data_dir", "agents", "projects"]) expect(line(r.lines, n)).toMatch(/^warning .*skipped/);
      expect(r.exitCode).toBe(1);
    }
    expect((await s.run({ configPath: join(s.root, "nope.yml") })).out).toContain("no config at");
  });

  it("AC-3 Node 22.12.0 against >=22.13 is a problem that names both versions; 22.13.0 and 24.1.0 are ok", () => {
    const bad = checkNodeVersion("22.12.0", ">=22.13");
    expect(bad.status).toBe("problem");
    expect(bad.detail).toContain("22.12.0");
    expect(bad.detail).toContain(">=22.13");
    expect(bad.fix).toBeTruthy();
    expect(checkNodeVersion("22.13.0", ">=22.13").status).toBe("ok");
    expect(checkNodeVersion("24.1.0", ">=22.13").status).toBe("ok");
  });

  it("AC-4 a missing claude-code, codex or acp command is a problem whose fix names the command", async () => {
    for (const [agent, cmd] of [
      ["{ driver: claude-code, command: no-such-claude }", "no-such-claude"],
      ["{ driver: codex, command: no-such-codex }", "no-such-codex"],
      ["{ driver: acp, command: no-such-acp }", "no-such-acp"],
    ] as const) {
      const s = await setup({ agent });
      const r = await s.run({ offline: true });
      expect(line(r.lines, `agent command ${cmd}`)).toMatch(/^problem /);
      expect(fixAfter(r.lines, `agent command ${cmd}`)).toMatch(new RegExp(`^\\s+fix: .*${cmd}`));
      expect(r.exitCode).toBe(1);
    }
    // A station override is checked too.
    const s = await setup({ agent: "{ driver: claude-code, command: claude }\n    agents:\n      review: { driver: codex, command: missing-codex }" });
    const r = await s.run({ offline: true });
    expect(line(r.lines, "agent command missing-codex")).toMatch(/^problem /);
    expect(r.exitCode).toBe(1);
  });

  it("AC-5 three stations with the same model and one with another model give exactly two stub calls", async () => {
    const s = await setup({
      agent: `{ driver: claude-code, command: claude, model: model-a }
    agents:
      grill: { driver: claude-code, command: claude, model: model-a }
      plan: { driver: claude-code, command: claude, model: model-a }
      review: { driver: claude-code, command: claude, model: model-b }`,
    });
    const r = await s.run();
    const calls = claudeCalls(s);
    expect(calls).toHaveLength(2);
    for (const c of calls) {
      expect(c).toContain("Reply with OK");
      expect(c).toContain("--max-budget-usd 0.05");
    }
    expect(calls.filter((c) => c.includes("--model model-a"))).toHaveLength(1);
    expect(calls.filter((c) => c.includes("--model model-b"))).toHaveLength(1);
    const infos = r.lines.filter((l) => l.startsWith("info") && l.includes("calling claude"));
    expect(infos).toHaveLength(2);
    // Each info line comes before the result of its call.
    for (const m of ["model-a", "model-b"]) {
      const info = r.lines.findIndex((l) => l.startsWith("info") && l.includes(`model ${m}`));
      const res = r.lines.findIndex((l) => l.includes(`agent login claude model ${m}`));
      expect(info).toBeGreaterThanOrEqual(0);
      expect(info).toBeLessThan(res);
    }
    expect(r.exitCode).toBe(0);
  });

  it('AC-6 is_error true or a non-zero exit is a problem with the error text and the fix "run claude and sign in again"', async () => {
    for (const body of [
      `echo '{"type":"result","is_error":true,"result":"Invalid API key · Please run /login"}'`,
      `echo 'Invalid API key · Please run /login' >&2\nexit 1`,
    ]) {
      const s = await setup({ claude: body });
      const r = await s.run();
      const l = line(r.lines, "agent login claude");
      expect(l).toMatch(/^problem /);
      expect(l).toContain("Invalid API key");
      expect(fixAfter(r.lines, "agent login claude")).toContain("run claude and sign in again");
      expect(r.exitCode).toBe(1);
    }
  });

  it("AC-7 a stub that does not finish is stopped and the check says it timed out", async () => {
    const s = await setup({ claude: "exec sleep 30" });
    const started = Date.now();
    const r = await s.run({ liveTimeoutMs: 300 });
    expect(Date.now() - started).toBeLessThan(15_000);
    expect(line(r.lines, "agent login claude")).toMatch(/^problem .*timed out/);
    expect(r.exitCode).toBe(1);
  });

  it("AC-8 with --offline there are no stub or forge calls, live prompt and forge checks are --offline warnings, exit code 0", async () => {
    const s = await setup();
    const r = await s.run({ offline: true });
    expect(claudeCalls(s)).toHaveLength(0);
    expect(s.forge.accessCalls).toBe(0);
    for (const n of ["agent login claude", "project app: forge token", "project app: repo", "project app: trigger label"]) {
      expect(line(r.lines, n)).toMatch(/^warning .*--offline/);
    }
    expect(r.lines.some((l) => l.startsWith("info"))).toBe(false);
    expect(r.exitCode).toBe(0);
  });

  it("AC-9 a rejected token, an unreachable repo or a missing label is a problem and dependent checks are warnings that name it", async () => {
    let s = await setup();
    s.forge.badToken = true;
    let r = await s.run({ offline: false });
    expect(line(r.lines, "project app: forge token")).toMatch(/^problem /);
    expect(fixAfter(r.lines, "project app: forge token")).toMatch(/^\s+fix: /);
    expect(line(r.lines, "project app: repo")).toMatch(/^warning .*forge token check/);
    expect(line(r.lines, "project app: trigger label")).toMatch(/^warning .*forge token check/);
    expect(r.exitCode).toBe(1);

    s = await setup();
    s.forge.repoMissing = true;
    r = await s.run();
    expect(line(r.lines, "project app: repo")).toMatch(/^problem /);
    expect(fixAfter(r.lines, "project app: repo")).toMatch(/^\s+fix: /);
    expect(line(r.lines, "project app: trigger label")).toMatch(/^warning .*repo check/);
    expect(r.exitCode).toBe(1);

    s = await setup();
    s.forge.repoLabels.clear();
    r = await s.run();
    expect(line(r.lines, "project app: trigger label")).toMatch(/^problem .*codeplant/);
    expect(fixAfter(r.lines, "project app: trigger label")).toMatch(/^\s+fix: .*codeplant/);
    expect(r.exitCode).toBe(1);

    // A forge that cannot even start (e.g. no gh login) is a token problem too.
    s = await setup();
    r = await s.run({
      forge: async () => {
        throw new Error("no GitHub token: run gh auth login");
      },
    });
    expect(line(r.lines, "project app: forge token")).toMatch(/^problem .*gh auth login/);
    expect(r.exitCode).toBe(1);
  });

  it("AC-17 the output does not contain the token value and names the secret forge_token", async () => {
    const s = await setup();
    // Built at runtime so the value is not a hard-coded credential in source.
    const token = ["fake", "forge", "value", "123"].join("-");
    s.forge.badToken = true;
    const r = await s.run({
      secrets: () => new EnvSecretProvider({ CODEPLANT_APP_FORGE_TOKEN: token }),
      forge: async () => {
        const f = s.forge;
        f.checkRepoAccess = async () => ({ status: "bad_token", message: `Bad credentials for ${token}` });
        return f;
      },
    });
    expect(r.out).not.toContain(token);
    expect(line(r.lines, "project app: forge token")).toMatch(/^problem .*forge_token/);
    expect(r.exitCode).toBe(1);
  });

  it("AC-10 ssh and https origin URLs for owner/repo are ok and owner/other is a problem that names both repos", async () => {
    const root = tempDir("codeplant-doctor-clone-");
    const project = (url: string, n: string) => {
      const dir = join(root, n);
      mkdirSync(dir);
      return { dir, url };
    };
    const cases = [project("git@github.com:owner/repo.git", "a"), project("https://github.com/owner/repo", "b"), project("https://github.com/owner/other.git", "c")];
    const results = [];
    for (const c of cases) {
      await git(c.dir, "init", "--quiet");
      await git(c.dir, "remote", "add", "origin", c.url);
      const cfg = parseConfig({ projects: [{ id: "p", repo: "owner/repo", local_path: c.dir, trigger_allowlist: ["a"], approvers: ["a"] }] });
      results.push(await checkClone(cfg.projects[0]!));
    }
    expect(results[0]!.status).toBe("ok");
    expect(results[1]!.status).toBe("ok");
    expect(results[2]!.status).toBe("problem");
    expect(results[2]!.detail).toContain("owner/other");
    expect(results[2]!.detail).toContain("owner/repo");
    expect(results[2]!.fix).toBeTruthy();
  });

  it("AC-11 a GitLab clone on gitlab.com is a problem when gitlab_base_url is https://gitlab.example.com", async () => {
    const dir = tempDir("codeplant-doctor-gl-");
    await git(dir, "init", "--quiet");
    await git(dir, "remote", "add", "origin", "git@gitlab.com:group/app.git");
    const cfg = parseConfig({
      projects: [{ id: "p", forge: "gitlab", gitlab_base_url: "https://gitlab.example.com", repo: "group/app", local_path: dir, trigger_allowlist: ["a"], approvers: ["a"] }],
    });
    const r = await checkClone(cfg.projects[0]!);
    expect(r.status).toBe("problem");
    expect(r.detail).toContain("gitlab.com");
    expect(r.detail).toContain("gitlab.example.com");
    await git(dir, "remote", "set-url", "origin", "https://gitlab.example.com/group/app.git");
    expect((await checkClone(cfg.projects[0]!)).status).toBe("ok");
  });

  it("AC-12 an invalid recipe on origin/main is a problem even when the working tree recipe is valid", async () => {
    const s = await setup();
    writeFiles(s.local, { ".codeplant/recipe.yml": "contract: codeplant/0.1\ncommands:\n  bogus: true\n" });
    await git(s.local, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-am", "break recipe");
    await git(s.local, "update-ref", "refs/remotes/origin/main", "HEAD");
    await git(s.local, "reset", "--quiet", "--hard", "HEAD~1");
    expect(readFileSync(join(s.local, ".codeplant/recipe.yml"), "utf8")).toBe(RECIPE);
    const r = await s.run({ offline: true });
    expect(line(r.lines, "project app: recipe")).toMatch(/^problem .*origin\/main.*invalid.*bogus/);
    expect(fixAfter(r.lines, "project app: recipe")).toMatch(/^\s+fix: /);
    expect(r.exitCode).toBe(1);
  });

  it('AC-13 a missing recipe on origin/main is a problem with the fix "run codeplant init"', async () => {
    const s = await setup();
    await git(s.local, "rm", "--quiet", ".codeplant/recipe.yml");
    await git(s.local, "-c", "user.name=t", "-c", "user.email=t@example.com", "commit", "--quiet", "-m", "drop recipe");
    await git(s.local, "update-ref", "refs/remotes/origin/main", "HEAD");
    const r = await s.run({ offline: true });
    expect(line(r.lines, "project app: recipe")).toMatch(/^problem .*missing/);
    expect(fixAfter(r.lines, "project app: recipe")).toContain("run codeplant init");
    expect(r.exitCode).toBe(1);
  });

  it("AC-14 without origin/main the recipe check reads the local main branch and is ok", async () => {
    const s = await setup();
    await git(s.local, "update-ref", "-d", "refs/remotes/origin/main");
    await git(s.local, "update-ref", "-d", "refs/remotes/origin/HEAD").catch(() => "");
    const r = await s.run({ offline: true });
    expect(line(r.lines, "project app: recipe")).toMatch(/^ok .*on main /);
    expect(r.exitCode).toBe(0);
  });

  it("AC-15 a read-only data_dir is a problem that names the path, exit code 1", async () => {
    if (process.getuid?.() === 0) return; // root can write to read-only directories
    const s = await setup();
    const dataDir = join(s.root, "data");
    mkdirSync(dataDir);
    chmodSync(dataDir, 0o500);
    try {
      const r = await s.run({ offline: true });
      expect(line(r.lines, "data_dir")).toMatch(/^problem /);
      expect(line(r.lines, "data_dir")).toContain(dataDir);
      expect(fixAfter(r.lines, "data_dir")).toMatch(/^\s+fix: /);
      expect(r.exitCode).toBe(1);
    } finally {
      chmodSync(dataDir, 0o700);
    }
  });

  it("AC-16 a failing docker command is a problem with sandbox docker, and there is no docker check with sandbox host", async () => {
    const docker = await setup({ extra: "sandbox: docker" });
    const failing = script(join(docker.bin, "docker"), "echo 'Cannot connect to the Docker daemon' >&2\nexit 1");
    const r = await docker.run({ offline: true, dockerCommand: failing });
    expect(line(r.lines, "docker")).toMatch(/^problem .*Cannot connect/);
    expect(fixAfter(r.lines, "docker")).toMatch(/^\s+fix: /);
    expect(r.exitCode).toBe(1);

    const host = await setup({ extra: "sandbox: host" });
    const h = await host.run({ offline: true, dockerCommand: failing });
    expect(h.lines.some((l) => l.includes("docker"))).toBe(false);
    expect(h.exitCode).toBe(0);
  });
});
