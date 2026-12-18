import { chmodSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { cloneUrl } from "../src/forge/urls.js";
import { PRIORITY_LABELS } from "../src/priority.js";
import { EncryptedFileSecretProvider, EnvSecretProvider } from "../src/secrets.js";
import { runSetup, type SetupOptions } from "../src/setup.js";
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
  const root = tempDir("codeplant-setup-");
  const { local, origin } = await makeRepo(root, SAMPLE_REPO);
  await git(local, "remote", "set-url", "origin", repoUrl);
  const forge = new FakeForge("acme/widget");
  for (const l of PRIORITY_LABELS) forge.repoLabels.add(l);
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
      forge: async () => forge,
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

describe("codeplant setup: clone, token, label and doctor", () => {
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

  it("AC-13 with the default secret provider and no CODEPLANT_MASTER_KEY, a forge function run prints `codeplant secrets set`, creates the label and runs doctor", async () => {
    const f = await fixture();
    f.forge.repoLabels.clear();
    const before = process.env.CODEPLANT_MASTER_KEY;
    delete process.env.CODEPLANT_MASTER_KEY;
    try {
      const r = await f.run({ ...yesFor(f), secrets: undefined });
      expect(r.written).toBe(true);
      expect(r.out).toContain("codeplant secrets set --project widget forge_token");
      expect(r.out).toContain("GITHUB_TOKEN");
      expect(r.out).toContain("GH_TOKEN");
      expect(process.env.CODEPLANT_MASTER_KEY).toBeUndefined();
      expect(f.forge.labelDescriptions.get("codeplant")).toBe("codeplant: start work on this ticket");
      expect(r.out).toMatch(/^summary: /m);
    } finally {
      if (before !== undefined) process.env.CODEPLANT_MASTER_KEY = before;
    }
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

  it("writeOnly stops after the write and runs no token, label or doctor step", async () => {
    const f = await fixture();
    f.forge.repoLabels.clear();
    const r = await f.run({ ...yesFor(f), writeOnly: true });
    expect(r.written).toBe(true);
    expect(r.exitCode).toBe(0);
    expect(f.forge.repoLabels.has("codeplant")).toBe(false);
    expect(r.out).not.toMatch(/^summary: /m);
  });

  it("AC-14 a caller with the openForge option also gets the label and doctor steps", async () => {
    const f = await fixture();
    f.forge.repoLabels.clear();
    const r = await f.run({ ...yesFor(f), forge: undefined, openForge: async () => f.forge });
    expect(r.written).toBe(true);
    expect(f.forge.repoLabels.has("codeplant")).toBe(true);
    expect(r.out).toMatch(/^summary: /m);
    expect(r.exitCode).toBe(await doctorExit(f));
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

});
