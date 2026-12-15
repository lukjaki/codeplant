import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_SETTINGS, loadSettings, saveSettings, type Settings } from "../desktop/src/settings.js";
import { setFlag } from "../src/flags.js";
import { nodeFs } from "./desktop-fakes.js";

describe("desktop settings", () => {
  let dir: string;
  let file: string;
  beforeEach(() => {
    setFlag("desktop_app", true);
    dir = mkdtempSync(join(tmpdir(), "cp-desktop-settings-"));
    file = join(dir, "Application Support", "dev.codeplant.desktop", "settings.json");
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it("AC-12 has the defaults from D6", () => {
    expect(DEFAULT_SETTINGS).toEqual({
      notify: true,
      sound: true,
      remind: false,
      remindEveryHours: 4,
      startOnOpen: false,
      restartAfterUpdate: true,
      cliPath: "",
    });
  });

  it("AC-12 a missing file gives every default", async () => {
    expect(await loadSettings(nodeFs, file)).toEqual(DEFAULT_SETTINGS);
  });

  it("AC-12 invalid JSON gives every default", async () => {
    const bad = join(dir, "bad.json");
    writeFileSync(bad, "{ not json");
    expect(await loadSettings(nodeFs, bad)).toEqual(DEFAULT_SETTINGS);
    writeFileSync(bad, "[1, 2]");
    expect(await loadSettings(nodeFs, bad)).toEqual(DEFAULT_SETTINGS);
  });

  it("AC-12 missing or wrong-type keys get their defaults", async () => {
    const partial = join(dir, "partial.json");
    writeFileSync(partial, JSON.stringify({ sound: false, remindEveryHours: "often", startOnOpen: 1, cliPath: "/opt/codeplant", extra: true }));
    expect(await loadSettings(nodeFs, partial)).toEqual({ ...DEFAULT_SETTINGS, sound: false, cliPath: "/opt/codeplant" });
    writeFileSync(partial, JSON.stringify({ remindEveryHours: -2 }));
    expect((await loadSettings(nodeFs, partial)).remindEveryHours).toBe(4);
  });

  it("AC-12 saved settings load back with the same values", async () => {
    const custom: Settings = {
      notify: false,
      sound: false,
      remind: true,
      remindEveryHours: 2,
      startOnOpen: true,
      restartAfterUpdate: false,
      cliPath: "/usr/local/bin/codeplant",
    };
    await saveSettings(nodeFs, file, custom);
    expect(JSON.parse(readFileSync(file, "utf8"))).toEqual(custom);
    expect(await loadSettings(nodeFs, file)).toEqual(custom);
  });

  it("loadSettings throws while desktop_app is off", async () => {
    setFlag("desktop_app", false);
    await expect(loadSettings(nodeFs, file)).rejects.toThrow(/desktop_app/);
    await expect(saveSettings(nodeFs, file, DEFAULT_SETTINGS)).rejects.toThrow(/desktop_app/);
  });
});
