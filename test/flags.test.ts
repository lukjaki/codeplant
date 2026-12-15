import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { loadConfig } from "../src/config.js";
import { createFlags, isOn } from "../src/flags.js";

describe("feature flags", () => {
  const declared = { new_floor: "the redesigned dashboard floor", fast_verify: "parallel Verify" };

  it("keeps every flag off until something turns it on", () => {
    const f = createFlags(declared);
    expect(f.isOn("new_floor")).toBe(false);
    expect(f.apply(["new_floor"])).toEqual([]);
    expect(f.isOn("new_floor")).toBe(true);
    expect(f.isOn("fast_verify")).toBe(false);
  });

  it("rejects a flag the code never declared, so a typo cannot silently stay off", () => {
    const f = createFlags(declared);
    expect(() => f.isOn("new_flor")).toThrow(/unknown feature flag "new_flor"/);
    expect(() => f.set("new_flor", true)).toThrow(/declare it in src\/flags.ts/);
  });

  it("ignores config entries for flags that no longer exist, and reports them", () => {
    const f = createFlags(declared);
    expect(f.apply(["removed_last_month", "fast_verify"])).toEqual(["removed_last_month"]);
    expect(f.isOn("fast_verify")).toBe(true);
  });

  it("lets a test force a flag either way, and reset puts everything back off", () => {
    const f = createFlags(declared);
    f.apply(["new_floor"]);
    f.set("new_floor", false);
    f.set("fast_verify", true);
    expect([f.isOn("new_floor"), f.isOn("fast_verify")]).toEqual([false, true]);
    f.reset();
    expect([f.isOn("new_floor"), f.isOn("fast_verify")]).toEqual([false, false]);
  });

  it("reads the flags list from the config file and warns about unknown names", () => {
    const dir = mkdtempSync(join(tmpdir(), "codeplant-flags-"));
    const path = join(dir, "config.yml");
    writeFileSync(path, "flags: [gone]\nprojects:\n  - { id: app, repo: acme/app, local_path: /tmp/app, trigger_allowlist: [a], approvers: [a] }\n");
    const warn = vi.spyOn(console, "error").mockImplementation(() => {});
    expect(loadConfig(path).flags).toEqual(["gone"]);
    expect(warn.mock.calls[0]?.[0]).toContain("ignoring unknown feature flag(s)");
    warn.mockRestore();
    expect(() => isOn("gone")).toThrow();
  });
});
