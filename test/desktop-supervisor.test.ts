import { beforeEach, describe, expect, it } from "vitest";
import { DEFAULT_ADDRESS, readServerAddress } from "../desktop/src/address.js";
import type { FoundCli } from "../desktop/src/cli.js";
import { probe } from "../desktop/src/health.js";
import { createSupervisor } from "../desktop/src/supervisor.js";
import { setFlag } from "../src/flags.js";
import { FakeClock, FakeFs, FakeHttp, FakeSpawner } from "./desktop-fakes.js";

const CLI: FoundCli = { kind: "found", path: "/opt/homebrew/bin/codeplant", envPath: "/usr/bin:/opt/homebrew/bin" };
const ADDRESS = { host: "127.0.0.1", port: 7420 };

function setup() {
  const spawner = new FakeSpawner();
  const http = new FakeHttp();
  const clock = new FakeClock();
  const supervisor = createSupervisor({ spawner, http, clock, address: ADDRESS });
  return { spawner, http, clock, supervisor };
}

/** A setup where the spawned factory answers /healthz after a few probes. */
async function runningOwned() {
  const s = setup();
  s.spawner.onSpawn = () => (s.http.healthyAfter = 3);
  await s.supervisor.start(CLI);
  const child = s.spawner.spawned[0]?.child;
  if (!child) throw new Error("no child spawned");
  return { ...s, child };
}

describe("desktop server address and health", () => {
  beforeEach(() => setFlag("desktop_app", true));

  it("reads server.host and server.port from the config file", async () => {
    const fs = new FakeFs();
    fs.files.set("/home/.codeplant/config.yml", "server:\n  host: 0.0.0.0\n  port: 8080\nprojects: []\n");
    expect(await readServerAddress(fs, "/home/.codeplant/config.yml")).toEqual({ host: "0.0.0.0", port: 8080 });
  });

  it("uses the CLI defaults when the config file or the values are missing", async () => {
    const fs = new FakeFs();
    expect(await readServerAddress(fs, "/missing.yml")).toEqual(DEFAULT_ADDRESS);
    fs.files.set("/c.yml", "server:\n  port: nope\n");
    expect(await readServerAddress(fs, "/c.yml")).toEqual({ host: "127.0.0.1", port: 7420 });
    fs.files.set("/bad.yml", "server: [unclosed");
    expect(await readServerAddress(fs, "/bad.yml")).toEqual(DEFAULT_ADDRESS);
  });

  it("probe is true only for 200 with { ok: true }", async () => {
    const http = new FakeHttp();
    expect(await probe(http, ADDRESS)).toBe(false);
    http.healthy = true;
    expect(await probe(http, ADDRESS)).toBe(true);
    expect(http.urls).toContain("http://127.0.0.1:7420/healthz");
    const wrong = { getJson: async () => ({ status: 200, body: { ok: false } }) };
    expect(await probe(wrong, ADDRESS)).toBe(false);
    const error = { getJson: async () => ({ status: 500, body: { ok: true } }) };
    expect(await probe(error, ADDRESS)).toBe(false);
  });
});

describe("desktop supervisor", () => {
  beforeEach(() => setFlag("desktop_app", true));

  it("AC-4 spawns codeplant start with the login shell PATH and becomes running (owned)", async () => {
    const { spawner, supervisor } = await runningOwned();
    expect(spawner.spawned).toHaveLength(1);
    const spawned = spawner.spawned[0];
    expect(spawned?.command).toBe(CLI.path);
    expect(spawned?.args).toEqual(["start"]);
    expect(spawned?.options.env.PATH).toBe(CLI.envPath);
    expect(supervisor.state()).toBe("running-owned");
  });

  it("AC-4 stays starting until /healthz answers", async () => {
    const { spawner, http, supervisor } = setup();
    const states: string[] = [];
    spawner.onSpawn = () => {
      states.push(supervisor.state());
      http.healthyAfter = 2;
    };
    expect(supervisor.state()).toBe("stopped");
    expect(await supervisor.start(CLI)).toBe("running-owned");
    expect(states).toEqual(["starting"]);
  });

  it("AC-4 becomes stopped when the child exits before /healthz answers", async () => {
    const { spawner, supervisor } = setup();
    spawner.onSpawn = (child) => child.exit(1);
    expect(await supervisor.start(CLI)).toBe("stopped");
  });

  it("AC-4 stops the child when /healthz never answers", async () => {
    const { spawner, supervisor } = setup();
    // The fake clock jumps on each sleep, so the start timeout passes at once; the child then gets SIGTERM.
    const started = supervisor.start(CLI);
    await waitFor(() => (spawner.spawned[0]?.child.signals.length ?? 0) > 0);
    const child = spawner.spawned[0]?.child;
    child?.exit(null);
    expect(await started).toBe("stopped");
    expect(child?.signals).toEqual(["SIGTERM"]);
  });

  it("AC-5 Stop sends SIGTERM and the state becomes stopped on exit", async () => {
    const { child, supervisor } = await runningOwned();
    const stopping = supervisor.stop();
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(supervisor.state()).toBe("stopping");
    child.exit(0);
    await stopping;
    expect(supervisor.state()).toBe("stopped");
  });

  it("AC-5 Quit sends SIGTERM to the owned child", async () => {
    const { child, supervisor } = await runningOwned();
    const quitting = supervisor.quit();
    expect(child.signals).toEqual(["SIGTERM"]);
    child.exit(0);
    await quitting;
    expect(supervisor.state()).toBe("stopped");
  });

  it("AC-6 an external factory shows as running (external) and Quit sends no signal", async () => {
    const { spawner, http, supervisor } = setup();
    http.healthy = true;
    expect(await supervisor.poll()).toBe("running-external");
    expect(await supervisor.start(CLI)).toBe("running-external");
    expect(spawner.spawned).toHaveLength(0);
    await supervisor.stop();
    await supervisor.quit();
    expect(spawner.signals).toEqual([]);
    expect(supervisor.state()).toBe("running-external");
    http.healthy = false;
    expect(await supervisor.poll()).toBe("stopped");
  });

  it("an owned factory stays owned across polls and becomes stopped when it exits by itself", async () => {
    const { child, supervisor } = await runningOwned();
    expect(await supervisor.poll()).toBe("running-owned");
    child.exit(0);
    expect(supervisor.state()).toBe("stopped");
  });

  it("AC-14 restart stops the owned child and spawns codeplant start once", async () => {
    const { spawner, http, child, supervisor } = await runningOwned();
    // The old server still answers /healthz twice after it exits; restart must wait for it.
    child.kill = (signal) => {
      child.signals.push(signal);
      http.unhealthyAfter = 2;
      child.exit(0);
    };
    let healthzWhenSpawned: boolean | undefined;
    spawner.onSpawn = () => {
      healthzWhenSpawned = http.healthy;
      http.healthyAfter = 2;
    };
    expect(await supervisor.restart(CLI)).toBe("running-owned");
    expect(child.signals).toEqual(["SIGTERM"]);
    expect(healthzWhenSpawned).toBe(false);
    expect(spawner.spawned).toHaveLength(2);
    expect(spawner.spawned[1]?.args).toEqual(["start"]);
    expect(spawner.spawned[1]?.options.env.PATH).toBe(CLI.envPath);
    expect(supervisor.state()).toBe("running-owned");
  });

  it("AC-15 restart sends no signal to an external factory", async () => {
    const { spawner, http, supervisor } = setup();
    http.healthy = true;
    await supervisor.poll();
    expect(await supervisor.restart(CLI)).toBe("running-external");
    expect(spawner.spawned).toHaveLength(0);
    expect(spawner.signals).toEqual([]);
  });

  it("restart throws while desktop_app is off", async () => {
    const { supervisor } = setup();
    setFlag("desktop_app", false);
    await expect(supervisor.restart(CLI)).rejects.toThrow(/desktop_app/);
  });

  it("createSupervisor throws while desktop_app is off", () => {
    setFlag("desktop_app", false);
    expect(() => setup()).toThrow(/desktop_app/);
  });
});

async function waitFor(check: () => boolean): Promise<void> {
  for (let i = 0; i < 1000 && !check(); i++) await new Promise((r) => setTimeout(r, 0));
}
