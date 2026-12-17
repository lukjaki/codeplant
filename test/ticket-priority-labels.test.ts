import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { runDoctor } from "../src/doctor.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { PRIORITY_LABELS } from "../src/priority.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { runSetup } from "../src/setup.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

/** Priority labels in doctor and setup, and the flag-off regression (ticket #46, flag `ticket_priority`). */

const OK_JSON = '{"type":"result","is_error":false,"result":"OK","total_cost_usd":0.001}';
const PRIORITY_CHECK = "project app: priority labels";
const FIX = "run codeplant setup or create the labels";

/** A valid doctor setup: a clone of acme/app with a valid recipe, a claude stub on PATH and a FakeForge. */
async function doctorFixture() {
  const root = tempDir("codeplant-priority-doctor-");
  const { local } = await makeRepo(root, SAMPLE_REPO);
  await git(local, "remote", "set-url", "origin", "git@github.com:acme/app.git");
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), `#!/bin/sh\necho '${OK_JSON}'\n`);
  chmodSync(join(bin, "claude"), 0o755);
  const forge = new FakeForge("acme/app");
  writeFileSync(
    join(root, "config.yml"),
    `data_dir: ${join(root, "data")}
projects:
  - id: app
    repo: acme/app
    local_path: ${local}
    trigger_allowlist: [alice]
    approvers: [alice]
    agent: { driver: claude-code, command: claude }
`,
  );
  const run = async () => {
    const lines: string[] = [];
    const report = await runDoctor({
      configPath: join(root, "config.yml"),
      print: (l) => lines.push(l),
      nodeVersion: "22.13.0",
      path: `${bin}:${process.env.PATH ?? ""}`,
      secrets: () => new EnvSecretProvider({}),
      forge: async () => forge,
    });
    return { ...report, lines };
  };
  return { forge, run };
}

/** A setup fixture: runSetup with --yes, offline, and a FakeForge for acme/widget. */
async function setupFixture() {
  const root = tempDir("codeplant-priority-setup-");
  const { local } = await makeRepo(root, SAMPLE_REPO);
  await git(local, "remote", "set-url", "origin", "https://github.com/acme/widget.git");
  const forge = new FakeForge("acme/widget");
  forge.tokenUser = "alice";
  const bin = join(root, "bin");
  mkdirSync(bin);
  writeFileSync(join(bin, "claude"), "#!/bin/sh\nexit 0\n");
  chmodSync(join(bin, "claude"), 0o755);
  let runs = 0;
  const run = async () => {
    const output = new PassThrough();
    let out = "";
    output.on("data", (c: Buffer) => (out += c.toString()));
    const result = await runSetup({
      configPath: join(root, `home${runs++}`, "config.yml"),
      output,
      path: bin,
      yes: true,
      repo: "acme/widget",
      localPath: local,
      offline: true,
      secrets: () => new EnvSecretProvider({}),
      forge: async () => forge,
    });
    return { ...result, out };
  };
  return { forge, run };
}

const priorityLabelsCreated = (forge: FakeForge) => [...forge.labelDescriptions.keys()].filter((l) => PRIORITY_LABELS.includes(l)).sort();

describe("priority labels in doctor", () => {
  it("AC-23 a missing codeplant:p1 label is a warning with the fix, and the doctor exit code stays 0", async () => {
    setFlag("ticket_priority", true);
    const d = await doctorFixture();
    for (const l of ["codeplant:p0", "codeplant:p2", "codeplant:p3"]) d.forge.repoLabels.add(l);
    const r = await d.run();
    const check = r.results.find((c) => c.name === PRIORITY_CHECK);
    expect(check?.status).toBe("warning");
    expect(check?.detail).toContain("codeplant:p1");
    expect(check?.detail).not.toContain("codeplant:p0");
    expect(check?.fix).toBe(FIX);
    const i = r.lines.findIndex((l) => l.includes(`${PRIORITY_CHECK}:`));
    expect(r.lines[i]).toMatch(/^warning /);
    expect(r.lines[i + 1]).toBe(`        fix: ${FIX}`);
    expect(r.results.filter((c) => c.status === "problem")).toEqual([]);
    expect(r.exitCode).toBe(0);
  });

  it("AC-24 with all four priority labels doctor reports no priority-label warning", async () => {
    setFlag("ticket_priority", true);
    const d = await doctorFixture();
    for (const l of PRIORITY_LABELS) d.forge.repoLabels.add(l);
    const r = await d.run();
    expect(r.results.find((c) => c.name === PRIORITY_CHECK)?.status).toBe("ok");
    expect(r.results.filter((c) => c.status === "warning")).toEqual([]);
    expect(r.exitCode).toBe(0);
  });

  it("AC-26 flag off: doctor has no priority-label check", async () => {
    const off = await doctorFixture();
    const r = await off.run();
    expect(r.results.map((c) => c.name)).not.toContain(PRIORITY_CHECK);
    expect(r.results.filter((c) => c.status !== "ok")).toEqual([]);
    expect(r.exitCode).toBe(0);
    // Base: one checkRepoAccess and one labelExists call for the trigger label.
    expect(off.forge.accessCalls).toBe(2);

    // Contrast: the same setup with the flag on gets the new warning.
    setFlag("ticket_priority", true);
    const on = await doctorFixture();
    const r2 = await on.run();
    expect(r2.results.map((c) => c.name).filter((n) => n !== PRIORITY_CHECK)).toEqual(r.results.map((c) => c.name));
    expect(r2.results.find((c) => c.name === PRIORITY_CHECK)?.status).toBe("warning");
    expect(on.forge.accessCalls).toBe(2 + PRIORITY_LABELS.length);
    expect(r2.exitCode).toBe(0);
  });
});

describe("priority labels in setup", () => {
  it("AC-25 setup creates codeplant:p1, p2 and p3 and does not create codeplant:p0 again", async () => {
    setFlag("ticket_priority", true);
    const s = await setupFixture();
    s.forge.repoLabels.add("codeplant:p0");
    const r = await s.run();
    expect(r.exitCode).toBe(0);
    expect(priorityLabelsCreated(s.forge)).toEqual(["codeplant:p1", "codeplant:p2", "codeplant:p3"]);
    for (const l of PRIORITY_LABELS) expect(s.forge.repoLabels.has(l)).toBe(true);
    expect(r.out).toContain('the label "codeplant:p0" exists in acme/widget');
    expect(r.out).toContain('created the label "codeplant:p1" in acme/widget');
  });

  it("AC-26 flag off: setup creates no priority labels", async () => {
    const off = await setupFixture();
    const r = await off.run();
    expect(r.exitCode).toBe(0);
    expect(priorityLabelsCreated(off.forge)).toEqual([]);
    expect(r.out).not.toContain("codeplant:p");

    // Contrast: with the flag on, setup creates the three missing labels.
    setFlag("ticket_priority", true);
    const on = await setupFixture();
    on.forge.repoLabels.add("codeplant:p0");
    await on.run();
    expect(priorityLabelsCreated(on.forge)).toEqual(["codeplant:p1", "codeplant:p2", "codeplant:p3"]);
  });
});

describe("priority and the scheduler", () => {
  it("AC-26 flag off: the scheduler orders a p0 job in grilling after an older p2 job in shipping", async () => {
    const root = tempDir();
    const store = new SqliteStore(":memory:");
    const config = parseConfig({
      data_dir: join(root, "data"),
      max_concurrent_jobs: 1,
      projects: [{ id: "app", repo: "acme/app", local_path: join(root, "app"), trigger_allowlist: ["alice"], approvers: ["alice"] }],
    });
    const forge = new FakeForge("acme/app", join(root, "origin"));
    const engine = () => new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}) });
    await store.createJob("app", 1, { state: "shipping", priority: "p2" });
    await store.createJob("app", 2, { state: "grilling", priority: "p0" });
    expect((await engine().runnable()).map((j) => j.id)).toEqual(["app-1"]);

    // Contrast: with the flag on, the p0 job starts first.
    setFlag("ticket_priority", true);
    expect((await engine().runnable()).map((j) => j.id)).toEqual(["app-2"]);
  });
});
