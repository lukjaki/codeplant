import { beforeEach, describe, expect, it } from "vitest";
import type { FoundCli } from "../desktop/src/cli.js";
import type { JobInfo } from "../desktop/src/jobs.js";
import { DEFAULT_SETTINGS, type Settings } from "../desktop/src/settings.js";
import { createSupervisor } from "../desktop/src/supervisor.js";
import { createUpdateWatcher } from "../desktop/src/update.js";
import { setFlag } from "../src/flags.js";
import { FakeClock, FakeHttp, FakeShell, FakeSpawner } from "./desktop-fakes.js";

const CLI: FoundCli = { kind: "found", path: "/opt/homebrew/bin/codeplant", envPath: "/usr/bin:/opt/homebrew/bin" };
const ADDRESS = { host: "127.0.0.1", port: 7420 };

const job = (id: string, state: string): JobInfo => ({ id, project_id: "alpha", ticket_number: 1, state });

async function setup(opts: { owned?: boolean; settings?: Partial<Settings> } = {}) {
  let version: string | undefined = "codeplant 0.1.0";
  const shell = new FakeShell((command, args) =>
    command === CLI.path && args[0] === "--version" && version !== undefined ? { code: 0, stdout: `${version}\n`, stderr: "" } : undefined,
  );
  const spawner = new FakeSpawner();
  const http = new FakeHttp();
  const clock = new FakeClock();
  const supervisor = createSupervisor({ spawner, http, clock, address: ADDRESS });
  // A spawned child answers /healthz soon, and exits (and stops answering) on SIGTERM.
  spawner.onSpawn = (child) => {
    http.healthyAfter = 2;
    child.kill = (signal) => {
      child.signals.push(signal);
      http.healthy = false;
      child.exit(0);
    };
  };
  if (opts.owned === false) {
    http.healthy = true;
    await supervisor.poll();
  } else {
    await supervisor.start(CLI);
  }
  const settings: Settings = { ...DEFAULT_SETTINGS, restartAfterUpdate: true, ...opts.settings };
  const watcher = createUpdateWatcher({ shell, clock, supervisor, settings: () => settings });
  return {
    shell,
    spawner,
    supervisor,
    watcher,
    clock,
    settings,
    setVersion: (v: string | undefined) => (version = v),
  };
}

describe("desktop update watcher", () => {
  beforeEach(() => setFlag("desktop_app", true));

  it("AC-14 shows restart-pending and does not restart while a job is active", async () => {
    const { watcher, setVersion, spawner, supervisor } = await setup();
    expect(await watcher.check(CLI)).toBe("idle");
    setVersion("codeplant 0.2.0");
    expect(await watcher.check(CLI)).toBe("restart-pending");
    const jobs = [job("j1", "implementing"), job("j2", "awaiting_reply")];
    expect(await watcher.tick(CLI, jobs)).toBe("restart-pending");
    expect(await watcher.tick(CLI, jobs)).toBe("restart-pending");
    expect(spawner.signals).toEqual([]);
    expect(spawner.spawned).toHaveLength(1);
    expect(supervisor.state()).toBe("running-owned");
  });

  it("AC-14 stops and starts the owned factory once when no job is active", async () => {
    const { watcher, setVersion, spawner, supervisor } = await setup();
    await watcher.check(CLI);
    setVersion("codeplant 0.2.0");
    await watcher.check(CLI);
    await watcher.tick(CLI, [job("j1", "verifying")]);
    expect(spawner.spawned).toHaveLength(1);
    const idle = [job("j1", "in_review"), job("j2", "awaiting_approval"), job("j3", "merged")];
    expect(await watcher.tick(CLI, idle)).toBe("idle");
    expect(spawner.spawned[0]?.child.signals).toEqual(["SIGTERM"]);
    expect(spawner.spawned).toHaveLength(2);
    expect(spawner.spawned[1]?.args).toEqual(["start"]);
    expect(supervisor.state()).toBe("running-owned");
    // The restart records the new version, so the same version causes no second restart.
    expect(await watcher.check(CLI)).toBe("idle");
    expect(await watcher.tick(CLI, idle)).toBe("idle");
    expect(spawner.spawned).toHaveLength(2);
  });

  it("AC-15 does not restart when auto-restart is off, and reports restart-available", async () => {
    const { watcher, setVersion, spawner } = await setup({ settings: { restartAfterUpdate: false } });
    await watcher.check(CLI);
    setVersion("codeplant 0.2.0");
    expect(await watcher.check(CLI)).toBe("restart-available");
    expect(await watcher.tick(CLI, [])).toBe("restart-available");
    expect(spawner.signals).toEqual([]);
    expect(spawner.spawned).toHaveLength(1);
  });

  it("AC-15 does not restart an external factory", async () => {
    const { watcher, setVersion, spawner, supervisor } = await setup({ owned: false });
    expect(supervisor.state()).toBe("running-external");
    await watcher.check(CLI);
    setVersion("codeplant 0.2.0");
    expect(await watcher.check(CLI)).toBe("idle");
    expect(await watcher.tick(CLI, [])).toBe("idle");
    expect(spawner.spawned).toHaveLength(0);
    expect(spawner.signals).toEqual([]);
  });

  it("AC-15 clears a pending restart when auto-restart is turned off", async () => {
    const { watcher, setVersion, spawner, settings } = await setup();
    await watcher.check(CLI);
    setVersion("codeplant 0.2.0");
    expect(await watcher.check(CLI)).toBe("restart-pending");
    settings.restartAfterUpdate = false;
    expect(await watcher.tick(CLI, [])).toBe("restart-available");
    expect(spawner.signals).toEqual([]);
  });

  it("the first version check never restarts", async () => {
    const { watcher, spawner } = await setup();
    expect(await watcher.check(CLI)).toBe("idle");
    expect(await watcher.tick(CLI, [])).toBe("idle");
    expect(spawner.spawned).toHaveLength(1);
    expect(spawner.signals).toEqual([]);
  });

  it("a failed or empty version check keeps the recorded version", async () => {
    const { watcher, setVersion, shell } = await setup();
    setVersion(undefined);
    expect(await watcher.check(CLI)).toBe("idle");
    setVersion("codeplant 0.1.0");
    await watcher.check(CLI);
    setVersion("  ");
    expect(await watcher.check(CLI)).toBe("idle");
    setVersion(undefined);
    expect(await watcher.check(CLI)).toBe("idle");
    setVersion("codeplant 0.1.0");
    expect(await watcher.check(CLI)).toBe("idle");
    expect(shell.calls.every((c) => c.command === CLI.path && c.args.join(" ") === "--version")).toBe(true);
  });

  it("checks every 30 minutes by default", async () => {
    const { watcher, clock } = await setup();
    expect(watcher.intervalMs).toBe(30 * 60 * 1000);
    expect(watcher.due()).toBe(true);
    await watcher.check(CLI);
    expect(watcher.due()).toBe(false);
    clock.time += 30 * 60 * 1000;
    expect(watcher.due()).toBe(true);
  });

  it("createUpdateWatcher throws while desktop_app is off", async () => {
    const { shell, supervisor, clock } = await setup();
    setFlag("desktop_app", false);
    expect(() => createUpdateWatcher({ shell, clock, supervisor, settings: () => DEFAULT_SETTINGS })).toThrow(/desktop_app/);
  });
});
