import { beforeEach, describe, expect, it } from "vitest";
import { onAppOpen } from "../desktop/src/app.js";
import type { CliResult } from "../desktop/src/cli.js";
import { DEFAULT_SETTINGS } from "../desktop/src/settings.js";
import { createSupervisor } from "../desktop/src/supervisor.js";
import { setFlag } from "../src/flags.js";
import { FakeClock, FakeHttp, FakeSpawner } from "./desktop-fakes.js";

const FOUND: CliResult = { kind: "found", path: "/opt/homebrew/bin/codeplant", envPath: "/usr/bin" };

function setup() {
  const spawner = new FakeSpawner();
  const http = new FakeHttp();
  spawner.onSpawn = () => (http.healthyAfter = 1);
  const supervisor = createSupervisor({ spawner, http, clock: new FakeClock(), address: { host: "127.0.0.1", port: 7420 } });
  return { spawner, http, supervisor };
}

describe("desktop app open", () => {
  beforeEach(() => setFlag("desktop_app", true));

  it("AC-13 starts the factory on open when the setting is on", async () => {
    const { spawner, supervisor } = setup();
    const settings = { ...DEFAULT_SETTINGS, startOnOpen: true };
    expect(await onAppOpen({ settings, configExists: true, cli: FOUND, supervisor })).toBe(true);
    expect(spawner.spawned).toHaveLength(1);
    expect(supervisor.state()).toBe("running-owned");
  });

  it("AC-13 does not start the factory when the setting is off", async () => {
    const { spawner, supervisor } = setup();
    expect(await onAppOpen({ settings: DEFAULT_SETTINGS, configExists: true, cli: FOUND, supervisor })).toBe(false);
    expect(spawner.spawned).toHaveLength(0);
    expect(supervisor.state()).toBe("stopped");
  });

  it("AC-13 does not start when a factory already answers", async () => {
    const { spawner, http, supervisor } = setup();
    http.healthy = true;
    const settings = { ...DEFAULT_SETTINGS, startOnOpen: true };
    expect(await onAppOpen({ settings, configExists: true, cli: FOUND, supervisor })).toBe(false);
    expect(spawner.spawned).toHaveLength(0);
    expect(supervisor.state()).toBe("running-external");
  });

  it("AC-13 does not start without a config file or a CLI", async () => {
    const settings = { ...DEFAULT_SETTINGS, startOnOpen: true };
    const a = setup();
    expect(await onAppOpen({ settings, configExists: false, cli: FOUND, supervisor: a.supervisor })).toBe(false);
    const b = setup();
    const notFound: CliResult = { kind: "not-found", envPath: "/usr/bin", instructions: "Install codeplant" };
    expect(await onAppOpen({ settings, configExists: true, cli: notFound, supervisor: b.supervisor })).toBe(false);
    expect(a.spawner.spawned.length + b.spawner.spawned.length).toBe(0);
  });

  it("onAppOpen throws while desktop_app is off", async () => {
    const { supervisor } = setup();
    setFlag("desktop_app", false);
    await expect(onAppOpen({ settings: DEFAULT_SETTINGS, configExists: true, cli: FOUND, supervisor })).rejects.toThrow(/desktop_app/);
  });
});
