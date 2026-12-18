import { chmodSync, mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import { describe, expect, it } from "vitest";
import { runDoctor } from "../src/doctor.js";
import { applyFlags, FLAGS } from "../src/flags.js";
import { PRIORITY_LABELS } from "../src/priority.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { runSetup } from "../src/setup.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, tempDir } from "./helpers.js";

/** Priority labels in doctor and setup (ticket #46). */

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
    const d = await doctorFixture();
    for (const l of PRIORITY_LABELS) d.forge.repoLabels.add(l);
    const r = await d.run();
    expect(r.results.find((c) => c.name === PRIORITY_CHECK)?.status).toBe("ok");
    expect(r.results.filter((c) => c.status === "warning")).toEqual([]);
    expect(r.exitCode).toBe(0);
  });
});

describe("priority labels in setup", () => {
  it("AC-25 setup creates codeplant:p1, p2 and p3 and does not create codeplant:p0 again", async () => {
    const s = await setupFixture();
    s.forge.repoLabels.add("codeplant:p0");
    const r = await s.run();
    expect(r.exitCode).toBe(0);
    expect(priorityLabelsCreated(s.forge)).toEqual(["codeplant:p1", "codeplant:p2", "codeplant:p3"]);
    for (const l of PRIORITY_LABELS) expect(s.forge.repoLabels.has(l)).toBe(true);
    expect(r.out).toContain('the label "codeplant:p0" exists in acme/widget');
    expect(r.out).toContain('created the label "codeplant:p1" in acme/widget');
  });
});

describe("ticket_priority flag removed", () => {
  it("AC-26 flag removed: a config that still lists ticket_priority keeps working, and doctor and setup handle priority labels with no flag on", async () => {
    expect(Object.hasOwn(FLAGS, "ticket_priority")).toBe(false);
    expect(applyFlags(["ticket_priority"])).toEqual(["ticket_priority"]);
    const d = await doctorFixture();
    for (const l of PRIORITY_LABELS) d.forge.repoLabels.add(l);
    const r = await d.run();
    expect(r.results.find((c) => c.name === PRIORITY_CHECK)?.status).toBe("ok");
    expect(r.exitCode).toBe(0);
    const s = await setupFixture();
    expect((await s.run()).exitCode).toBe(0);
    expect(priorityLabelsCreated(s.forge)).toEqual([...PRIORITY_LABELS].sort());
  });
});
