import { existsSync, readFileSync, utimesSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RESTART_EXIT_CODE, shouldSupervise } from "../src/supervise.js";
import { CHECK_INTERVAL_MS, computeFingerprint, readRunStatus, RUN_STATUS_FILE, startUpdateCheck, UpdateChecker, wantsChecker } from "../src/update.js";
import { tempDir, writeFiles } from "./helpers.js";

function codeDir(version = "1.2.3") {
  const root = tempDir();
  writeFiles(root, {
    "package.json": JSON.stringify({ name: "codeplant", version }),
    "dist/cli.js": "console.log('cli');\n",
    "dist/engine/engine.js": "export const x = 1;\n",
    "dist/readme.md": "not code\n",
  });
  return { root, dir: join(root, "dist") };
}

afterEach(() => {
  vi.useRealTimers();
});

describe("code fingerprint", () => {
  it("AC-1 stays equal without a change and changes the hash, not the version, when a file changes", () => {
    const { dir } = codeDir();
    const a = computeFingerprint(dir);
    const b = computeFingerprint(dir);
    expect(a).toEqual(b);
    expect(a.version).toBe("1.2.3");
    expect(a.hash).toMatch(/^[0-9a-f]{64}$/);
    writeFiles(dir, { "engine/engine.js": "export const x = 2;\n" });
    const c = computeFingerprint(dir);
    expect(c.version).toBe("1.2.3");
    expect(c.hash).not.toBe(a.hash);
  });

  it("AC-2 ignores new modification times when the content is identical", () => {
    const { dir } = codeDir();
    const before = computeFingerprint(dir);
    writeFiles(dir, { "cli.js": "console.log('cli');\n", "engine/engine.js": "export const x = 1;\n" });
    const later = new Date(Date.now() + 3_600_000);
    utimesSync(join(dir, "cli.js"), later, later);
    expect(computeFingerprint(dir)).toEqual(before);
    const logs: string[] = [];
    const checker = new UpdateChecker({ dir, log: (m) => logs.push(m) });
    writeFiles(dir, { "cli.js": "console.log('cli');\n" });
    expect(checker.check()).toBe(false);
    expect(logs).toEqual([]);
  });
});

describe("update checker", () => {
  it("AC-3 logs exactly one warning with the old and new version and short hashes", () => {
    const { root, dir } = codeDir("0.0.1");
    const logs: string[] = [];
    let updates = 0;
    const checker = new UpdateChecker({ dir, log: (m) => logs.push(m), onUpdate: () => updates++ });
    const old = checker.start;
    writeFiles(root, { "package.json": JSON.stringify({ version: "0.0.2" }) });
    writeFiles(dir, { "cli.js": "console.log('new');\n" });
    expect(checker.check()).toBe(true);
    const first = computeFingerprint(dir);
    writeFiles(dir, { "cli.js": "console.log('newer');\n" });
    expect(checker.check()).toBe(true);
    expect(logs).toHaveLength(1);
    expect(updates).toBe(1);
    const warning = logs[0]!;
    expect(warning).toContain("Restart");
    expect(warning).toContain("0.0.1");
    expect(warning).toContain("0.0.2");
    expect(warning).toContain(old.hash.slice(0, 8));
    expect(warning).toContain(first.hash.slice(0, 8));
    expect(warning).not.toContain(old.hash.slice(0, 9));
  });

  it("AC-4 checks every 60 seconds, and run --once gets no checker", () => {
    vi.useFakeTimers();
    const { dir } = codeDir();
    const checker = new UpdateChecker({ dir, log: () => {} });
    const spy = vi.spyOn(checker, "check");
    checker.startTimer();
    vi.advanceTimersByTime(CHECK_INTERVAL_MS - 1);
    expect(spy).toHaveBeenCalledTimes(0);
    vi.advanceTimersByTime(1);
    expect(spy).toHaveBeenCalledTimes(1);
    vi.advanceTimersByTime(CHECK_INTERVAL_MS * 2);
    expect(spy).toHaveBeenCalledTimes(3);
    checker.stop();
    expect(CHECK_INTERVAL_MS).toBe(60_000);
    expect(wantsChecker("run")).toBe(true);
    expect(wantsChecker("serve")).toBe(true);
    expect(wantsChecker("dashboard")).toBe(true);
    expect(wantsChecker("run", { once: true })).toBe(false);
  });
});

describe("run status file", () => {
  it("AC-5 records that the run process needs a restart, with its start and current fingerprints", () => {
    const { dir } = codeDir();
    const dataDir = join(tempDir(), "data");
    const checker = startUpdateCheck({ command: "run", dir, dataDir, log: () => {}, restartOnUpdate: false, exit: () => {} });
    checker.stop();
    expect(readRunStatus(dataDir)).toMatchObject({ restart_needed: false, start: checker.start, current: checker.start });
    writeFiles(dir, { "cli.js": "console.log('new');\n" });
    checker.check();
    const status = readRunStatus(dataDir)!;
    expect(status.restart_needed).toBe(true);
    expect(status.start).toEqual(checker.start);
    expect(status.current).toEqual(computeFingerprint(dir));
    expect(status.current?.hash).not.toBe(status.start?.hash);
    expect(typeof status.updated_at).toBe("string");
    expect(existsSync(join(dataDir, RUN_STATUS_FILE))).toBe(true);
  });
});

describe("restart on update", () => {
  it("AC-13 makes the dashboard exit at once with the restart exit code", () => {
    const { dir } = codeDir();
    const exits: number[] = [];
    const checker = startUpdateCheck({ command: "dashboard", dir, log: () => {}, restartOnUpdate: true, exit: (c) => exits.push(c) });
    checker.stop();
    writeFiles(dir, { "cli.js": "console.log('new');\n" });
    checker.check();
    expect(exits).toEqual([RESTART_EXIT_CODE]);
  });

  it("drains the engine before run and serve restart", () => {
    const { dir } = codeDir();
    const exits: number[] = [];
    let onDrained: (() => void) | null = null;
    const engine = { drainForRestart: (cb: () => void) => void (onDrained = cb) };
    const checker = startUpdateCheck({ command: "serve", dir, engine, log: () => {}, restartOnUpdate: true, exit: (c) => exits.push(c) });
    checker.stop();
    writeFiles(dir, { "cli.js": "console.log('new');\n" });
    checker.check();
    expect(exits).toEqual([]);
    onDrained!();
    expect(exits).toEqual([RESTART_EXIT_CODE]);
  });

  it("AC-15 starts no parent process and logs no warning without the flag and with no code change", () => {
    expect(shouldSupervise({}, {})).toBe(false);
    expect(shouldSupervise({ restartOnUpdate: false }, {})).toBe(false);
    expect(shouldSupervise({ restartOnUpdate: true }, {})).toBe(true);
    expect(shouldSupervise({ restartOnUpdate: true }, { CODEPLANT_SUPERVISED_CHILD: "1" })).toBe(false);
    for (const command of ["run", "serve", "dashboard"] as const) {
      const { dir } = codeDir();
      const dataDir = join(tempDir(), "data");
      const logs: string[] = [];
      const exits: number[] = [];
      let drains = 0;
      const engine = { drainForRestart: () => void drains++ };
      const checker = startUpdateCheck({ command, dir, dataDir, engine, log: (m) => logs.push(m), restartOnUpdate: false, exit: (c) => exits.push(c) });
      checker.stop();
      expect(checker.check()).toBe(false);
      expect(logs).toEqual([]);
      expect(exits).toEqual([]);
      expect(drains).toBe(0);
      if (command === "run") expect(JSON.parse(readFileSync(join(dataDir, RUN_STATUS_FILE), "utf8"))).toMatchObject({ restart_needed: false });
      else expect(existsSync(join(dataDir, RUN_STATUS_FILE))).toBe(false);
    }
  });
});
