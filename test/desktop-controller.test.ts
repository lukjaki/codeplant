import { describe, expect, it } from "vitest";
import { createController, type ControllerOptions } from "../desktop/src/controller.js";
import type { Notice } from "../desktop/src/notify.js";
import type { TrayView, WindowName } from "../desktop/src/ports.js";
import { FakeClock, FakeFs, FakeHttp, FakeShell, FakeSpawner } from "./desktop-fakes.js";

const CONFIG = "/Users/me/.codeplant/config.yml";
const SETTINGS = "/Users/me/Library/Application Support/codeplant/settings.json";
const CLI_PATH = "/opt/homebrew/bin/codeplant";

type TrayFrame = Parameters<TrayView["render"]>[0];

function setup(config: string | null = "server:\n  host: 127.0.0.2\n  port: 8123\n") {
  const fs = new FakeFs();
  fs.executables.add(CLI_PATH);
  if (config !== null) fs.files.set(CONFIG, config);
  const shell = new FakeShell((command, args) => {
    if (command === "/bin/zsh") return { code: 0, stdout: "/usr/bin:/opt/homebrew/bin\n", stderr: "" };
    if (command === CLI_PATH && args[0] === "--version") return { code: 0, stdout: "0.0.1\n", stderr: "" };
    return undefined;
  });
  const http = new FakeHttp();
  const spawner = new FakeSpawner();
  spawner.onSpawn = () => (http.healthy = true);
  const frames: TrayFrame[] = [];
  const opened: { name: WindowName; url?: string }[] = [];
  const notices: Notice[] = [];
  const opts: ControllerOptions = {
    fs,
    shell,
    http,
    spawner,
    clock: new FakeClock(),
    tray: { render: (f) => frames.push(f) },
    windows: { open: (name, url) => opened.push(url === undefined ? { name } : { name, url }) },
    notifier: { show: (n) => notices.push(n) },
    configFile: CONFIG,
    settingsFile: SETTINGS,
    shellPath: "/bin/zsh",
  };
  const last = () => {
    const f = frames[frames.length - 1];
    if (!f) throw new Error("no tray frame");
    return f;
  };
  return { fs, shell, http, spawner, frames, opened, notices, opts, last, controller: createController(opts) };
}

const job = (id: string, state: string) => ({ id, project_id: "acme", ticket_number: 7, state });

describe("desktop controller", () => {
  it("reports startup to the floor and accepts only one simultaneous start from the floor and tray", async () => {
    const t = setup();
    const states: string[] = [];
    t.opts.onJobs = (_server, _jobs, status, runner) => states.push(status + "/" + runner);
    t.http.jobs = { status: 200, body: [] };
    await t.controller.init();
    await Promise.all([t.controller.action("start"), t.controller.action("start")]);
    expect(t.spawner.spawned).toHaveLength(1);
    expect(states).toEqual(["offline/stopped", "offline/starting", "live/running-owned"]);
  });

  it("offers a retry when the CLI exits during startup", async () => {
    const t = setup();
    t.spawner.onSpawn = (child) => child.exit(1);
    let result = "";
    t.opts.onJobs = (_server, _jobs, _status, runner) => { result = runner; };
    await t.controller.init();
    await t.controller.action("start");
    expect(result).toBe("failed");
    expect(t.last().menu.start).toBe(true);
    t.spawner.onSpawn = () => (t.http.healthy = true);
    await t.controller.action("start");
    expect(result).toBe("running-owned");
  });

  it("targets a specific work order from notifications and routes classic to the browser", async () => {
    const t = setup();
    let focus: string | undefined;
    let external: string | undefined;
    t.opts.windows.open = (_name, _url, id) => { focus = id; };
    t.opts.windows.openExternal = (url) => { external = url; };
    await t.controller.init();
    t.controller.notificationClicked("job/7");
    expect(focus).toBe("job/7");
    await t.controller.action("openClassic");
    expect(external).toBe("http://127.0.0.2:8123");
  });

  it("AC-18 Open dashboard opens the dashboard window at the configured host and port", async () => {
    const t = setup();
    await t.controller.init();
    await t.controller.action("openDashboard");
    expect(t.opened).toEqual([{ name: "dashboard", url: "http://127.0.0.2:8123" }]);
  });

  it("AC-18 a click on a notification opens the dashboard window", async () => {
    const t = setup();
    await t.controller.init();
    t.controller.notificationClicked();
    expect(t.opened).toEqual([{ name: "dashboard", url: "http://127.0.0.2:8123" }]);
  });

  it("AC-19 the tray shows the running state and the waiting count after start, stop and a job that starts to wait", async () => {
    const t = setup();
    await t.controller.init();
    expect(t.last()).toMatchObject({ title: "", tooltip: "Factory stopped", menu: { start: true, stop: false } });

    t.http.jobs = { status: 200, body: [job("j1", "implementing")] };
    await t.controller.action("start");
    expect(t.spawner.spawned[0]).toMatchObject({ command: CLI_PATH, args: ["start"] });
    expect(t.last()).toMatchObject({ title: "", tooltip: "Factory running", menu: { start: false, stop: true } });

    t.http.jobs = { status: 200, body: [job("j1", "awaiting_plan_approval")] };
    await t.controller.poll();
    expect(t.last()).toMatchObject({ title: "1", tooltip: "Factory running · 1 waiting" });

    const stopping = t.controller.action("stop");
    t.http.healthy = false;
    t.spawner.spawned[0]?.child.exit(0);
    await stopping;
    expect(t.spawner.signals).toEqual(["SIGTERM"]);
    expect(t.last()).toMatchObject({ title: "", tooltip: "Factory stopped", menu: { start: true, stop: false } });
  });

  it("AC-19 a job that starts to wait sends one notice to the notifier", async () => {
    const t = setup();
    t.http.healthy = true;
    t.http.jobs = { status: 200, body: [job("j1", "implementing")] };
    await t.controller.init();
    t.http.jobs = { status: 200, body: [job("j1", "awaiting_review")] };
    await t.controller.poll();
    await t.controller.poll();
    expect(t.notices).toHaveLength(1);
    expect(t.notices[0]).toMatchObject({ jobId: "j1", kind: "waiting" });
  });

  it("AC-19 jobs that already wait when the factory starts get no notice", async () => {
    const t = setup();
    await t.controller.init();
    expect(t.last().title).toBe("");
    t.http.jobs = { status: 200, body: [job("j1", "awaiting_review")] };
    await t.controller.action("start");
    await t.controller.poll();
    expect(t.last()).toMatchObject({ title: "1", tooltip: "Factory running · 1 waiting" });
    expect(t.notices).toEqual([]);
  });

  it("AC-19 a stop and a start do not notify again for jobs that waited before the stop", async () => {
    const t = setup();
    t.http.healthy = true;
    t.http.jobs = { status: 200, body: [job("j1", "awaiting_review")] };
    await t.controller.init();
    t.http.healthy = false;
    await t.controller.poll();
    expect(t.last().title).toBe("");
    t.http.healthy = true;
    await t.controller.poll();
    expect(t.last().title).toBe("1");
    expect(t.notices).toEqual([]);
  });

  it("AC-16 CLI commands run with the login shell PATH", async () => {
    const t = setup();
    await t.controller.init();
    expect(t.shell.path).toBe("/usr/bin:/opt/homebrew/bin");
    const cliCalls = t.shell.calls.filter((c) => c.command === CLI_PATH);
    expect(cliCalls.length).toBeGreaterThan(0);
    expect(cliCalls.every((c) => c.path === "/usr/bin:/opt/homebrew/bin")).toBe(true);
  });

  it("AC-16 the controller opens the first-run window and Start stays disabled when the config file is missing", async () => {
    const t = setup(null);
    await t.fs.writeText(SETTINGS, JSON.stringify({ startOnOpen: true }));
    await t.controller.init();
    expect(t.opened).toEqual([{ name: "firstrun" }]);
    expect(t.last().menu.start).toBe(false);
    await t.controller.action("start");
    expect(t.spawner.spawned).toEqual([]);
  });

  it("Quit stops an owned factory and sends no signal to an external one", async () => {
    const owned = setup();
    await owned.controller.init();
    await owned.controller.action("start");
    const quitting = owned.controller.action("quit");
    owned.spawner.spawned[0]?.child.exit(0);
    await quitting;
    expect(owned.spawner.signals).toEqual(["SIGTERM"]);

    const external = setup();
    external.http.healthy = true;
    await external.controller.init();
    expect(external.last().tooltip).toBe("Factory running (external)");
    await external.controller.action("quit");
    expect(external.spawner.spawned).toEqual([]);
    expect(external.spawner.signals).toEqual([]);
  });
});
