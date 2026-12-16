import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { parse as parseYaml } from "yaml";
import { ConfigSchema } from "../src/config.js";
import { setFlag } from "../src/flags.js";
import { lineDiff, runSetup, type SetupOptions } from "../src/setup.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, tempDir } from "./helpers.js";

interface Fixture {
  root: string;
  local: string;
  configPath: string;
  forge: FakeForge;
  /** A PATH directory with only the given agent commands. */
  bin: (...commands: string[]) => string;
  run: (opts?: Partial<SetupOptions> & { answers?: string[] }) => Promise<{ exitCode: number; written: boolean; out: string }>;
}

async function fixture(repoUrl = "https://github.com/acme/widget.git"): Promise<Fixture> {
  setFlag("setup_command", true);
  const root = tempDir("codeplant-setup-");
  const { local } = await makeRepo(root, SAMPLE_REPO);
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
    const result = await runSetup({
      configPath,
      output,
      input,
      path: defaultPath,
      openForge: async () => forge,
      // These tests cover the questions and the config write; test/setup-finish.test.ts covers the rest.
      writeOnly: true,
      ...opts,
    });
    return { ...result, out };
  };
  return { root, local, configPath, forge, bin, run };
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
    expect(r.out).not.toMatch(/missing/);
    expect(r.exitCode).toBe(0);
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
    expect(r.exitCode).toBe(0);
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
    expect(r.exitCode).toBe(0);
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
      const r = await f.run({ ...yesFor(f), path: f.bin(...commands) });
      expect(r.exitCode).toBe(0);
      const cfg = ConfigSchema.parse(parseYaml(readFileSync(f.configPath, "utf8")));
      return { driver: cfg.projects[0]!.agent.driver, out: r.out };
    };
    expect((await driverWith("codex")).driver).toBe("codex");
    const both = await driverWith("claude", "codex");
    expect(both.driver).toBe("claude-code");
    expect(both.out).not.toContain("warning");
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

  it("lineDiff marks removed and added lines", () => {
    expect(lineDiff("a\nb\nc\n", "a\nx\nc\n")).toEqual(["  a", "- b", "+ x", "  c"]);
    expect(lineDiff("", "a\n")).toEqual(["+ a"]);
  });
});
