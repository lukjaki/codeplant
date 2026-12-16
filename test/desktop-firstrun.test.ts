import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FoundCli } from "../desktop/src/cli.js";
import { createFirstRun } from "../desktop/src/firstrun.js";
import { setFlag } from "../src/flags.js";
import { FakeFs, FakeShell, nodeFs } from "./desktop-fakes.js";

const CLI: FoundCli = { kind: "found", path: "/usr/local/bin/codeplant", envPath: "/usr/bin" };
const CONFIG = "/Users/me/.codeplant/config.yml";
const EXAMPLE = "# example config\nprojects: []\n";

function shell() {
  return new FakeShell((command, args) => {
    const line = [command, ...args].join(" ");
    if (line === `${CLI.path} config example`) return { code: 0, stdout: EXAMPLE, stderr: "" };
    if (line === `${CLI.path} doctor --offline`) return { code: 0, stdout: "doctor: all checks pass\n", stderr: "" };
    if (command === "open") return { code: 0, stdout: "", stderr: "" };
    return undefined;
  });
}

describe("desktop first run", () => {
  beforeEach(() => setFlag("desktop_app", true));

  it("AC-16 reports a first run when the config file is missing", async () => {
    const firstRun = createFirstRun({ fs: new FakeFs(), shell: shell(), configFile: CONFIG });
    expect(await firstRun.isFirstRun()).toBe(true);
  });

  it("AC-16 accept writes the `codeplant config example` output to the config path, then runs `codeplant doctor --offline` and returns its output", async () => {
    const fs = new FakeFs();
    const sh = shell();
    const result = await createFirstRun({ fs, shell: sh, configFile: CONFIG }).accept(CLI);
    expect(fs.files.get(CONFIG)).toBe(EXAMPLE);
    expect(fs.dirs.has("/Users/me/.codeplant")).toBe(true);
    expect(result).toEqual({ written: true, doctor: "doctor: all checks pass" });
    const lines = sh.calls.map((c) => [c.command, ...c.args].join(" "));
    expect(lines).toEqual([`${CLI.path} config example`, `open -t ${CONFIG}`, `${CLI.path} doctor --offline`]);
  });

  it("AC-16 accept runs the CLI given at creation, not a value that is not a found CLI", async () => {
    const fs = new FakeFs();
    const sh = shell();
    const firstRun = createFirstRun({ fs, shell: sh, configFile: CONFIG, cli: CLI });
    const result = await firstRun.accept({ path: CONFIG } as unknown as FoundCli);
    expect(fs.files.get(CONFIG)).toBe(EXAMPLE);
    expect(result).toEqual({ written: true, doctor: "doctor: all checks pass" });
    const lines = sh.calls.map((c) => [c.command, ...c.args].join(" "));
    expect(lines).toEqual([`${CLI.path} config example`, `open -t ${CONFIG}`, `${CLI.path} doctor --offline`]);
    // With no argument, accept uses the CLI given at creation too.
    const fs2 = new FakeFs();
    const sh2 = shell();
    expect((await createFirstRun({ fs: fs2, shell: sh2, configFile: CONFIG, cli: CLI }).accept()).written).toBe(true);
    expect(sh2.calls[0]?.command).toBe(CLI.path);
  });

  it("AC-17 reports no first run and never writes when the config file exists (FakeFs and a real temporary folder with nodeFs)", async () => {
    const fs = new FakeFs();
    fs.files.set(CONFIG, "mine: true\n");
    const firstRun = createFirstRun({ fs, shell: shell(), configFile: CONFIG });
    expect(await firstRun.isFirstRun()).toBe(false);
    expect(await firstRun.accept(CLI)).toEqual({ written: false, doctor: "" });
    expect(fs.writes).toEqual([]);
    expect(fs.files.get(CONFIG)).toBe("mine: true\n");

    const dir = await mkdtemp(join(tmpdir(), "codeplant-firstrun-"));
    try {
      const file = join(dir, "config.yml");
      await writeFile(file, "mine: true\n");
      const real = createFirstRun({ fs: nodeFs, shell: shell(), configFile: file });
      expect(await real.isFirstRun()).toBe(false);
      expect((await real.accept(CLI)).written).toBe(false);
      expect(await readFile(file, "utf8")).toBe("mine: true\n");
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("AC-17 accept does not overwrite a config file that appeared after detection", async () => {
    const dir = await mkdtemp(join(tmpdir(), "codeplant-firstrun-"));
    try {
      const file = join(dir, "config.yml");
      // The file appears between the exists() check and the write.
      let checks = 0;
      const racyFs = {
        ...nodeFs,
        exists: async (path: string) => {
          const there = await nodeFs.exists(path);
          if (path === file && ++checks === 1) await writeFile(file, "mine: true\n");
          return there;
        },
      };
      const sh = shell();
      const result = await createFirstRun({ fs: racyFs, shell: sh, configFile: file }).accept(CLI);
      expect(result.written).toBe(false);
      expect(await readFile(file, "utf8")).toBe("mine: true\n");
      expect(sh.calls.some((c) => c.args.includes("doctor"))).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  it("the module throws while desktop_app is off", async () => {
    setFlag("desktop_app", false);
    expect(() => createFirstRun({ fs: new FakeFs(), shell: shell(), configFile: CONFIG })).toThrow(/desktop_app/);
  });
});
