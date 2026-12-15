import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ConfigSchema } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { setFlag } from "../src/flags.js";
import { cloneUrl } from "../src/forge/urls.js";
import { EncryptedFileSecretProvider, EnvSecretProvider } from "../src/secrets.js";
import { lineDiff, runSetup, type SetupOptions } from "../src/setup.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, tempDir } from "./helpers.js";

interface Fixture {
  root: string;
  local: string;
  /** The bare origin repository of the clone. */
  origin: string;
  /** The PATH that runs use by default. */
  defaultPath: string;
  configPath: string;
  forge: FakeForge;
  /** A PATH directory with only the given agent commands. */
  bin: (...commands: string[]) => string;
  run: (opts?: Partial<SetupOptions> & { answers?: string[] }) => Promise<{ exitCode: number; written: boolean; out: string }>;
}

async function fixture(repoUrl = "https://github.com/acme/widget.git"): Promise<Fixture> {
  setFlag("setup_command", true);
  const root = tempDir("codeplant-setup-");
  const { local, origin } = await makeRepo(root, SAMPLE_REPO);
  await git(local, "remote", "set-url", "origin", repoUrl);
  const forge = new FakeForge("acme/widget");
  forge.tokenUser = "alice";
  const configPath = join(root, "home", "config.yml");
  let binCount = 0;
  const bin = (...commands: string[]) => {
    const dir = join(root, `bin${binCount++}`);
    mkdirSync(dir);
    for (const c of commands) {
      writeFileSync(join(dir, c), "#!/bin/sh\nexit 0\n");
      chmodSync(join(dir, c), 0o755);
    }
    return dir;
  };
  const defaultPath = bin("claude");
  const run: Fixture["run"] = async (opts = {}) => {
    const output = new PassThrough();
    let out = "";
    output.on("data", (c: Buffer) => (out += c.toString()));
    let input: PassThrough | undefined;
    if (opts.answers) {
      input = new PassThrough();
      input.end(opts.answers.map((a) => `${a}\n`).join(""));
    }
    // Doctor runs at the end: offline by default (no live agent prompt), and a secret provider
    // that cannot store values, so no run reads a token or writes a secrets file.
    const result = await runSetup({
      configPath,
      output,
      input,
      path: defaultPath,
      offline: true,
      secrets: () => new EnvSecretProvider({}),
      openForge: async () => forge,
      ...opts,
    });
    return { ...result, out };
  };
  return { root, local, origin, defaultPath, configPath, forge, bin, run };
}

/** The exit code that an offline runDoctor gives for the config file of the fixture. */
async function doctorExit(f: Fixture, path = f.defaultPath): Promise<number> {
  const report = await runDoctor({ configPath: f.configPath, offline: true, path, secrets: () => new EnvSecretProvider({}), print: () => {} });
  return report.exitCode;
}

const yesFor = (f: Fixture): Partial<SetupOptions> => ({ yes: true, repo: "acme/widget", localPath: f.local, offline: true });

function writeConfig(f: Fixture, text: string): void {
  mkdirSync(join(f.root, "home"), { recursive: true });
  writeFileSync(f.configPath, text);
}

const existingConfig = (f: Fixture) => `# my codeplant config
data_dir: ${join(f.root, "data")}
poll_interval_seconds: 30 # poll often
projects:
  - id: other
    repo: acme/other
    local_path: /tmp/other
    trigger_allowlist: [bob]
    approvers: [bob]
  # the widget project
  - id: widget
    forge: github
    repo: acme/widget
    local_path: ${f.local}
    base_branch: main
    trigger_allowlist: [alice, carol]
    approvers: [alice]
    agent: { driver: claude-code, model: opus }
    limits:
      repair_retries: 5
`;

describe("codeplant setup", () => {
  it("setup refuses to run with setup_command off", async () => {
    const f = await fixture();
    setFlag("setup_command", false);
    await expect(f.run(yesFor(f))).rejects.toThrow(/setup_command/);
    expect(existsSync(f.configPath)).toBe(false);
  });

  it("AC-1 writes a config that ConfigSchema accepts with project 'widget', repo 'acme/widget', forge github and ['alice'] logins", async () => {
    const f = await fixture();
    const r = await f.run(yesFor(f));
    expect(r.exitCode).toBe(0);
    expect(r.written).toBe(true);
    const parsed = ConfigSchema.safeParse(parseYaml(readFileSync(f.configPath, "utf8")));
    expect(parsed.success).toBe(true);
    const projects = parsed.data!.projects;
    expect(projects).toHaveLength(1);
    expect(projects[0]).toMatchObject({ id: "widget", repo: "acme/widget", forge: "github", trigger_allowlist: ["alice"], approvers: ["alice"] });
    expect(existsSync(`${f.configPath}.bak`)).toBe(false);
  });

  it("AC-1 accepts a doctor-style forge function in the forge option and writes the token user as logins", async () => {
    const f = await fixture();
    const r = await f.run({ ...yesFor(f), openForge: undefined, forge: async () => f.forge });
    expect(r.exitCode).toBe(0);
    const projects = ConfigSchema.parse(parseYaml(readFileSync(f.configPath, "utf8"))).projects;
    expect(projects[0]).toMatchObject({ id: "widget", forge: "github", trigger_allowlist: ["alice"], approvers: ["alice"] });
  });

  it("AC-8 with a forge function in the forge option, Enter at each question accepts forge github and the token user", async () => {
    const f = await fixture();
    const r = await f.run({ repo: "acme/widget", localPath: f.local, openForge: undefined, forge: async () => f.forge, answers: ["", "", "", "", "", "", "", "", "", "y"] });
    expect(r.out).not.toMatch(/must be github or gitlab/);
    expect(r.exitCode).toBe(0);
    const projects = ConfigSchema.parse(parseYaml(readFileSync(f.configPath, "utf8"))).projects;
    expect(projects[0]).toMatchObject({ id: "widget", forge: "github", trigger_allowlist: ["alice"], approvers: ["alice"] });
  });

  it("AC-2 --update changes only base_branch and keeps other projects, fields and comments; config.yml.bak holds the old file content", async () => {
    const f = await fixture();
    const old = existingConfig(f);
    writeConfig(f, old);
    const r = await f.run({ yes: true, update: true, projectId: "widget", baseBranch: "release" });
    expect(r.out).not.toMatch(/missing value/);
    expect(r.exitCode).toBe(await doctorExit(f));
    expect(r.written).toBe(true);
    const next = readFileSync(f.configPath, "utf8");
    expect(next).toBe(old.replace(`    base_branch: main\n`, `    base_branch: release\n`));
    expect(readFileSync(`${f.configPath}.bak`, "utf8")).toBe(old);
  });

  it("AC-2 --update keeps a top-level comment at the end of the file without an added blank line", async () => {
    const f = await fixture();
    const old = `${existingConfig(f)}# end of file\n`;
    writeConfig(f, old);
    const r = await f.run({ yes: true, update: true, projectId: "widget", baseBranch: "release" });
    expect(r.exitCode).toBe(await doctorExit(f));
    expect(readFileSync(f.configPath, "utf8")).toBe(old.replace(`    base_branch: main\n`, `    base_branch: release\n`));
    expect(readFileSync(`${f.configPath}.bak`, "utf8")).toBe(old);
  });

  it("AC-3 an existing project without --update exits 1, names --update and leaves the file unchanged", async () => {
    const f = await fixture();
    const old = existingConfig(f);
    writeConfig(f, old);
    const r = await f.run({ ...yesFor(f), baseBranch: "release" });
    expect(r.exitCode).toBe(1);
    expect(r.out).toContain("--update");
    expect(readFileSync(f.configPath, "utf8")).toBe(old);
    expect(existsSync(`${f.configPath}.bak`)).toBe(false);
  });

  it("AC-4 --project-id 'gadget' adds a project and keeps 'widget' unchanged", async () => {
    const f = await fixture("https://github.com/acme/gadget.git");
    const old = existingConfig(f).replace(`local_path: ${f.local}`, "local_path: /tmp/widget");
    writeConfig(f, old);
    const r = await f.run({ yes: true, projectId: "gadget", repo: "acme/gadget", localPath: f.local });
    expect(r.exitCode).toBe(await doctorExit(f));
    const next = readFileSync(f.configPath, "utf8");
    expect(next.startsWith(old)).toBe(true);
    const cfg = ConfigSchema.parse(parseYaml(next));
    const before = ConfigSchema.parse(parseYaml(old));
    expect(cfg.projects.map((p) => p.id)).toEqual(["other", "widget", "gadget"]);
    expect(cfg.projects[1]).toEqual(before.projects[1]);
    expect(cfg.projects[2]).toMatchObject({ repo: "acme/gadget", trigger_allowlist: ["alice"] });
  });

  it("AC-5 --yes without --repo exits 1, names --repo and creates no config file", async () => {
    const f = await fixture();
    const r = await f.run({ yes: true, localPath: f.local });
    expect(r.exitCode).toBe(1);
    expect(r.out).toContain("--repo");
    expect(existsSync(f.configPath)).toBe(false);
  });

  it("AC-6 --yes without a token user exits 1, names --trigger-allowlist and --approvers and writes no config file", async () => {
    const f = await fixture();
    f.forge.tokenUser = null;
    const r = await f.run(yesFor(f));
    expect(r.exitCode).toBe(1);
    expect(r.out).toContain("--trigger-allowlist");
    expect(r.out).toContain("--approvers");
    expect(existsSync(f.configPath)).toBe(false);
  });

  it("AC-7 answer 'no' prints a diff and leaves the config file unchanged with no config.yml.bak", async () => {
    const f = await fixture("https://github.com/acme/gadget.git");
    const old = existingConfig(f);
    writeConfig(f, old);
    const r = await f.run({ repo: "acme/gadget", localPath: f.local, answers: ["", "", "", "", "", "", "", "", "", "no"] });
    expect(r.exitCode).toBe(0);
    expect(r.written).toBe(false);
    expect(r.out).toContain("+   - id: gadget");
    expect(r.out).toContain("+     repo: acme/gadget");
    expect(readFileSync(f.configPath, "utf8")).toBe(old);
    expect(existsSync(`${f.configPath}.bak`)).toBe(false);
  });

  it("AC-8 defaults come from the repo name, origin/HEAD 'develop' and FakeForge user 'alice'; scripted Enter at each question accepts the defaults", async () => {
    const f = await fixture("https://github.com/acme/My_Widget.git");
    await git(f.local, "update-ref", "refs/remotes/origin/develop", "HEAD");
    await git(f.local, "symbolic-ref", "refs/remotes/origin/HEAD", "refs/remotes/origin/develop");
    const r = await f.run({ repo: "acme/My_Widget", localPath: f.local, answers: ["", "", "", "", "", "", "", "", "", "yes"] });
    expect(r.out).toContain("project id [my-widget]");
    expect(r.out).toContain("forge (github or gitlab) [github]");
    expect(r.out).toContain("base branch [develop]");
    expect(r.out).toContain("trigger allowlist (comma-separated logins) [alice]");
    expect(r.out).toContain("approvers (comma-separated logins) [alice]");
    expect(r.exitCode).toBe(0);
    expect(r.written).toBe(true);
    const cfg = ConfigSchema.parse(parseYaml(readFileSync(f.configPath, "utf8")));
    expect(cfg.projects[0]).toMatchObject({
      id: "my-widget",
      forge: "github",
      base_branch: "develop",
      trigger_allowlist: ["alice"],
      approvers: ["alice"],
    });
  });

  it("AC-9 picks codex, then claude-code, then claude-code with a warning", async () => {
    const driverWith = async (...commands: string[]) => {
      const f = await fixture();
      const path = f.bin(...commands);
      const r = await f.run({ ...yesFor(f), path });
      expect(r.exitCode).toBe(await doctorExit(f, path));
      const cfg = ConfigSchema.parse(parseYaml(readFileSync(f.configPath, "utf8")));
      return { driver: cfg.projects[0]!.agent.driver, out: r.out };
    };
    expect((await driverWith("codex")).driver).toBe("codex");
    const both = await driverWith("claude", "codex");
    expect(both.driver).toBe("claude-code");
    expect(both.out).not.toContain("warning: neither claude nor codex");
    const none = await driverWith();
    expect(none.driver).toBe("claude-code");
    expect(none.out).toContain("warning: neither claude nor codex is on PATH");
  });

  it("AC-11 a clone of another repo makes setup exit 1, print that the path is not a clone of the repo, and write no config", async () => {
    const f = await fixture("https://github.com/acme/other.git");
    const r = await f.run(yesFor(f));
    expect(r.exitCode).toBe(1);
    expect(r.out).toContain(`${f.local} is not a clone of acme/widget`);
    expect(existsSync(f.configPath)).toBe(false);
  });

  it("asks for another path when the clone check fails in an interactive run", async () => {
    const f = await fixture();
    const other = tempDir("codeplant-setup-other-");
    const { local: wrong } = await makeRepo(other, SAMPLE_REPO);
    await git(wrong, "remote", "set-url", "origin", "https://github.com/acme/other.git");
    const r = await f.run({ repo: "acme/widget", localPath: wrong, answers: ["", "", "", "", f.local, "", "", "", "", "", "y"] });
    expect(r.out).toContain(`${wrong} is not a clone of acme/widget`);
    expect(r.written).toBe(true);
    expect(ConfigSchema.parse(parseYaml(readFileSync(f.configPath, "utf8"))).projects[0]!.local_path).toBe(f.local);
  });

  it("cloneUrl returns the GitHub and GitLab HTTPS URLs without a token", () => {
    expect(cloneUrl({ forge: "github", repo: "acme/widget", gitlab_base_url: "https://gitlab.com" })).toBe("https://github.com/acme/widget");
    expect(cloneUrl({ forge: "gitlab", repo: "grp/sub/widget", gitlab_base_url: "https://git.example.com/" })).toBe("https://git.example.com/grp/sub/widget");
  });

  it("AC-10 --clone with --clone-url to a local bare repo clones to the local path; the origin URL contains no token", async () => {
    const f = await fixture();
    const target = join(f.root, "projects", "widget");
    const r = await f.run({ ...yesFor(f), localPath: target, clone: true, cloneUrl: f.origin });
    expect(existsSync(join(target, ".git"))).toBe(true);
    expect(existsSync(join(target, "README.md"))).toBe(true);
    const url = (await git(target, "remote", "get-url", "origin")).trim();
    expect(url).toBe(f.origin);
    expect(url).not.toContain("@");
    expect(r.written).toBe(true);
    expect(r.exitCode).toBe(await doctorExit(f));
  });

  it("--yes without --clone and a missing local path does not clone and prints the --clone hint", async () => {
    const f = await fixture();
    const target = join(f.root, "projects", "widget");
    const r = await f.run({ ...yesFor(f), localPath: target });
    expect(existsSync(target)).toBe(false);
    expect(r.out).toContain("--clone");
  });

  it("an interactive run asks to clone a missing local path and clones on Enter", async () => {
    const f = await fixture();
    const target = join(f.root, "projects", "widget");
    const r = await f.run({ repo: "acme/widget", localPath: target, cloneUrl: f.origin, answers: ["", "", "", "", "", "", "", "", "", "", "y"] });
    expect(r.out).toContain(`clone ${f.origin} to ${target}? [Y/n]`);
    expect(existsSync(join(target, ".git"))).toBe(true);
    expect(r.written).toBe(true);
  });

  it("a failing git clone prints the git error, exits 1 and writes no config", async () => {
    const f = await fixture();
    const target = join(f.root, "projects", "widget");
    const r = await f.run({ ...yesFor(f), localPath: target, clone: true, cloneUrl: join(f.root, "missing.git") });
    expect(r.exitCode).toBe(1);
    expect(r.out).toMatch(/git clone failed/);
    expect(existsSync(f.configPath)).toBe(false);
  });

  it("AC-12 with an EncryptedFileSecretProvider (master key set), --token-stdin stores the token under widget/forge_token and the config file does not contain it", async () => {
    const f = await fixture();
    const file = join(f.root, "secrets.enc");
    const provider = new EncryptedFileSecretProvider(file, "test-master-key");
    const input = new PassThrough();
    input.end("tok-SECRET-123\n");
    const r = await f.run({ ...yesFor(f), tokenStdin: true, input, secrets: () => provider });
    expect(r.written).toBe(true);
    expect(await provider.get("widget", "forge_token")).toBe("tok-SECRET-123");
    expect(readFileSync(f.configPath, "utf8")).not.toContain("tok-SECRET-123");
    expect(r.out).not.toContain("tok-SECRET-123");
  });

  it("AC-12 an interactive run asks for the token and stores the answer", async () => {
    const f = await fixture();
    const provider = new EncryptedFileSecretProvider(join(f.root, "secrets.enc"), "test-master-key");
    const r = await f.run({ repo: "acme/widget", localPath: f.local, secrets: () => provider, answers: ["", "", "", "", "", "", "", "", "", "y", "tok-ASKED"] });
    expect(r.out).toContain("forge token (Enter to skip)");
    expect(await provider.get("widget", "forge_token")).toBe("tok-ASKED");
    expect(readFileSync(f.configPath, "utf8")).not.toContain("tok-ASKED");
  });

  it("AC-13 with a provider that cannot store values, setup does not read stdin, prints `codeplant secrets set` and the GITHUB_TOKEN/GH_TOKEN/gh sources, writes the config and creates no master key or secrets file", async () => {
    const f = await fixture();
    const input = new PassThrough();
    input.end("tok-UNREAD\n");
    const before = process.env.CODEPLANT_MASTER_KEY;
    const r = await f.run({ ...yesFor(f), tokenStdin: true, input });
    expect(input.readableLength).toBeGreaterThan(0);
    expect(r.out).toContain("codeplant secrets set --project widget forge_token");
    expect(r.out).toContain("CODEPLANT_MASTER_KEY");
    expect(r.out).toContain("GITHUB_TOKEN");
    expect(r.out).toContain("GH_TOKEN");
    expect(r.out).toContain("gh auth login");
    expect(r.written).toBe(true);
    expect(existsSync(f.configPath)).toBe(true);
    expect(process.env.CODEPLANT_MASTER_KEY).toBe(before);
    expect(existsSync(join(f.root, "secrets.enc"))).toBe(false);
  });

  it("AC-14 creates the missing trigger label with the description 'codeplant: start work on this ticket' and does not create an existing label again", async () => {
    const f = await fixture();
    f.forge.repoLabels.clear();
    const r = await f.run(yesFor(f));
    expect(f.forge.repoLabels.has("codeplant")).toBe(true);
    expect(f.forge.labelDescriptions.get("codeplant")).toBe("codeplant: start work on this ticket");
    expect(r.out).toContain('created the label "codeplant"');

    const g = await fixture();
    g.forge.failCreateLabel = true; // a create call would throw
    const again = await g.run(yesFor(g));
    expect(g.forge.labelDescriptions.size).toBe(0);
    expect(again.out).not.toMatch(/cannot create/);
  });

  it("AC-15 a failing createLabel prints the error, still writes the config, runs doctor and exits with the doctor exit code", async () => {
    const f = await fixture();
    f.forge.repoLabels.clear();
    f.forge.failCreateLabel = true;
    const r = await f.run(yesFor(f));
    expect(r.out).toContain('cannot create label "codeplant"');
    expect(r.written).toBe(true);
    expect(existsSync(f.configPath)).toBe(true);
    expect(r.out).toMatch(/^summary: /m);
    expect(r.exitCode).toBe(await doctorExit(f));
  });

  it("AC-16 setup --offline runs doctor offline on the written config, prints the doctor lines and exits with the code that runDoctor gives for the same config", async () => {
    const f = await fixture();
    const r = await f.run(yesFor(f));
    const lines: string[] = [];
    const report = await runDoctor({ configPath: f.configPath, offline: true, path: f.defaultPath, secrets: () => new EnvSecretProvider({}), print: (l) => lines.push(l) });
    expect(r.exitCode).toBe(report.exitCode);
    expect(r.out).toContain(`ok      config: ${f.configPath} loads`);
    expect(r.out).toContain("skipped: --offline");
    expect(r.out).toContain(lines.at(-1)!);

    // A config with a problem: the setup exit code follows doctor.
    const g = await fixture();
    const bad = await g.run({ ...yesFor(g), path: g.bin() });
    expect(bad.written).toBe(true);
    expect(bad.out).toMatch(/problem +agent command claude/);
    expect(bad.exitCode).toBe(1);
  });

  it("AC-16 setup runs doctor also when the config already has the values", async () => {
    const f = await fixture();
    await f.run(yesFor(f));
    const r = await f.run({ ...yesFor(f), update: true });
    expect(r.written).toBe(false);
    expect(r.out).toContain("nothing to write");
    expect(r.out).toMatch(/^summary: /m);
    expect(r.exitCode).toBe(await doctorExit(f));
  });

  it("lineDiff marks removed and added lines", () => {
    expect(lineDiff("a\nb\nc\n", "a\nx\nc\n")).toEqual(["  a", "- b", "+ x", "  c"]);
    expect(lineDiff("", "a\n")).toEqual(["+ a"]);
  });
});
