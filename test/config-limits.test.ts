import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../src/config.js";
import { setFlag } from "../src/flags.js";

const PROJECT = { id: "p1", repo: "owner/repo", local_path: "/tmp/x", trigger_allowlist: ["a"], approvers: ["a"] };
const limitsOf = (limits?: Record<string, unknown>) =>
  parseConfig({ projects: [{ ...PROJECT, ...(limits ? { limits } : {}) }] }).projects[0]!.limits;

describe("quiet_minutes and stall_minutes", () => {
  it("AC-20 with factory_activity on and no limits set, quiet_minutes is 10 and stall_minutes is 20", () => {
    setFlag("factory_activity", true);
    const limits = limitsOf();
    expect(limits.quiet_minutes).toBe(10);
    expect(limits.stall_minutes).toBe(20);
    expect(limitsOf({ repair_retries: 1 })).toMatchObject({ quiet_minutes: 10, stall_minutes: 20 });
  });

  it("AC-20 with factory_activity off and no limits set, stall_minutes stays 120", () => {
    const limits = limitsOf();
    expect(limits.stall_minutes).toBe(120);
    expect(limits.quiet_minutes).toBeUndefined();
  });

  it("AC-20 an explicit stall_minutes keeps its value with the flag on", () => {
    setFlag("factory_activity", true);
    expect(limitsOf({ stall_minutes: 45 })).toMatchObject({ quiet_minutes: 10, stall_minutes: 45 });
    expect(limitsOf({ quiet_minutes: 5 })).toMatchObject({ quiet_minutes: 5, stall_minutes: 20 });
  });

  it("AC-21 quiet_minutes 20 and stall_minutes 20 is rejected with an error that names quiet_minutes and stall_minutes", () => {
    expect(() => limitsOf({ quiet_minutes: 20, stall_minutes: 20 })).toThrow(/quiet_minutes \(20\) must be smaller than stall_minutes \(20\)/);
    setFlag("factory_activity", true);
    expect(() => limitsOf({ quiet_minutes: 20, stall_minutes: 20 })).toThrow(/quiet_minutes.*stall_minutes/);
  });

  it("AC-21 quiet_minutes 30 with the flag-on default stall_minutes of 20 is rejected", () => {
    setFlag("factory_activity", true);
    expect(() => limitsOf({ quiet_minutes: 30 })).toThrow(/quiet_minutes \(30\) must be smaller than stall_minutes \(20\)/);
  });

  describe("loadConfig", () => {
    let dir: string;
    afterEach(() => rmSync(dir, { recursive: true, force: true }));

    const load = (yaml: string) => {
      dir = mkdtempSync(join(tmpdir(), "cp-limits-"));
      const path = join(dir, "config.yml");
      writeFileSync(path, yaml);
      return loadConfig(path).projects[0]!.limits;
    };
    const projectYaml = `projects:
  - id: p1
    repo: owner/repo
    local_path: /tmp/x
    trigger_allowlist: [a]
    approvers: [a]
`;

    it("AC-20 loadConfig of a file that lists factory_activity under flags gives stall_minutes 20", () => {
      expect(load(`flags: [factory_activity]\n${projectYaml}`)).toMatchObject({ quiet_minutes: 10, stall_minutes: 20 });
    });

    it("AC-20 loadConfig of a file without flags keeps stall_minutes 120", () => {
      const limits = load(projectYaml);
      expect(limits.stall_minutes).toBe(120);
      expect(limits.quiet_minutes).toBeUndefined();
    });
  });
});
