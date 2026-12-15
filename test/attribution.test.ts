import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir, writeFiles } from "./helpers.js";

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

const BUG_SPEC = `---
contract: codeplant/0.1
ticket: "github:acme/app#1"
work_type: bug
intent: add() must return the sum again.
acceptance_criteria:
  - id: AC-1
    given: two numbers
    when: the helper is called
    then: add returns their sum
    verification: automated-test
repro:
  steps: ["call add(2, 3)"]
  expected: "5"
  actual: "-1"
---
`;

const BUG_TEST = 'import { add } from "../src/math.mjs";\n// AC-1 adds\nconst r = add(2, 3);\nif (r !== 5) throw new Error(`AC-1 add returned ${r}`);\n';

const BROKEN_ADD = "export function add(a, b) {\n  return a - b;\n}\n";

async function commitAll(local: string, files: Record<string, string>, message: string): Promise<string> {
  writeFiles(local, files);
  await git(local, "add", "-A");
  await git(local, ...ID, "commit", "--quiet", "-m", message);
  await git(local, "push", "--quiet", "origin", "HEAD:main");
  return git(local, "rev-parse", "HEAD");
}

/** Run a bug ticket through grill and reproduce, so that defect attribution runs. */
async function runBugTicket(root: string, local: string, forge: FakeForge): Promise<SqliteStore> {
  forge.addTicket(1, "add() is broken", "add(2, 3) returns -1", "alice");
  const store = new SqliteStore(":memory:");
  const driver = new ScriptedDriver({
    grill: (ctx) => ctx.write(".codeplant/out/spec.md", BUG_SPEC),
    reproduce: (ctx) => {
      ctx.write("test/add-bug.test.mjs", BUG_TEST);
      ctx.write(
        ".codeplant/out/repro.json",
        JSON.stringify({ contract: "codeplant/0.1", mode: "automated", ac: "AC-1", test: { file: "test/add-bug.test.mjs", name: "AC-1 adds", expected_failure: "AC-1 add returned -1" } }),
      );
    },
  });
  const config = parseConfig({
    data_dir: join(root, "data"),
    projects: [
      {
        id: "app",
        forge: "github",
        repo: "acme/app",
        local_path: local,
        trigger_allowlist: ["alice"],
        approvers: ["alice"],
        holdout: { enabled: false },
        review: { lenses: ["spec"] },
        limits: { station_retries: 1, repair_retries: 1 },
      },
    ],
  });
  const e = new Engine({ config, store, forge: () => forge, driver: () => driver });
  await e.runUntilIdle();
  forge.comment(1, "alice", "/approve-spec");
  await e.runUntilIdle();
  expect(driver.calls.slice(0, 2)).toEqual(["grill", "reproduce"]);
  return store;
}

describe("defect attribution", () => {
  it("AC-8 reports unknown when the test_select script does not exist in the older commits", async () => {
    const root = tempDir();
    // c0: the bug is already present, but the test runner (test_select) does not exist yet.
    const { [`test/run.mjs`]: runner, ...withoutRunner } = SAMPLE_REPO;
    const { origin, local } = await makeRepo(root, {
      ...withoutRunner,
      "src/math.mjs": "export function add(a, b) {\n  return a - b;\n}\n",
      "test/add.test.mjs": "// covered by the bug test\n",
    });
    // c1: change request #7 only adds the test runner. It does not touch add().
    writeFiles(local, { "test/run.mjs": runner! });
    await git(local, "add", "-A");
    await git(local, ...ID, "commit", "--quiet", "-m", "Add test runner (#7)");
    await git(local, "push", "--quiet", "origin", "HEAD:main");
    const forge = new FakeForge("acme/app", origin);
    forge.commitToCr.set(await git(local, "rev-parse", "HEAD"), [7]);
    forge.addTicket(1, "add() is broken", "add(2, 3) returns -1", "alice");
    const store = new SqliteStore(":memory:");

    const driver = new ScriptedDriver({
      grill: (ctx) => ctx.write(".codeplant/out/spec.md", BUG_SPEC),
      reproduce: (ctx) => {
        ctx.write("test/add-bug.test.mjs", BUG_TEST);
        ctx.write(
          ".codeplant/out/repro.json",
          JSON.stringify({ contract: "codeplant/0.1", mode: "automated", ac: "AC-1", test: { file: "test/add-bug.test.mjs", name: "AC-1 adds", expected_failure: "AC-1 add returned -1" } }),
        );
      },
    });
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [
        {
          id: "app",
          forge: "github",
          repo: "acme/app",
          local_path: local,
          trigger_allowlist: ["alice"],
          approvers: ["alice"],
          holdout: { enabled: false },
          review: { lenses: ["spec"] },
          limits: { station_retries: 1, repair_retries: 1 },
        },
      ],
    });
    const e = new Engine({ config, store, forge: () => forge, driver: () => driver });
    await e.runUntilIdle();
    forge.comment(1, "alice", "/approve-spec");
    await e.runUntilIdle();

    expect(driver.calls.slice(0, 2)).toEqual(["grill", "reproduce"]);
    const attributionEvents = (await store.listEvents("app-1")).filter((ev) => ev.type === "attribution").map((ev) => ev.data);
    expect(await store.listAttributions("app")).toEqual([]);
    expect(attributionEvents).toEqual([expect.objectContaining({ status: "inconclusive", reason: expect.stringMatching(/\S/) })]);
    const unknown = forge.commentsOn(1).filter((c) => c.body.includes("/attribute"));
    expect(unknown).toHaveLength(1);
    expect(unknown[0]!.body.trimEnd().endsWith("<!-- codeplant -->")).toBe(true);
  });

  it("AC-9 reports unknown when the reproduction test already fails at the oldest commit", async () => {
    const root = tempDir();
    const { origin, local } = await makeRepo(root, { ...SAMPLE_REPO, "src/math.mjs": BROKEN_ADD });
    await commitAll(local, { "README.md": "# sample\n\nMore text.\n" }, "Update readme (#3)");
    const forge = new FakeForge("acme/app", origin);
    const store = await runBugTicket(root, local, forge);

    const attributionEvents = (await store.listEvents("app-1")).filter((ev) => ev.type === "attribution").map((ev) => ev.data);
    expect(await store.listAttributions("app")).toEqual([]);
    expect(attributionEvents).toEqual([expect.objectContaining({ status: "inconclusive", reason: expect.stringMatching(/\S/) })]);
    const unknown = forge.commentsOn(1).filter((c) => c.body.includes("/attribute"));
    expect(unknown).toHaveLength(1);
    expect(unknown[0]!.body.trimEnd().endsWith("<!-- codeplant -->")).toBe(true);
  });

  it("AC-10 proposes the commit from which the reproduction test fails", async () => {
    const root = tempDir();
    const { origin, local } = await makeRepo(root, SAMPLE_REPO);
    await commitAll(local, { "README.md": "# sample\n\nMore text.\n" }, "Update readme (#3)");
    const x = await commitAll(local, { "src/math.mjs": BROKEN_ADD }, "Rework add (#7)");
    await commitAll(local, { "README.md": "# sample\n\nEven more text.\n" }, "Update readme (#8)");
    const forge = new FakeForge("acme/app", origin);
    forge.commitToCr.set(x, [7]);
    const store = await runBugTicket(root, local, forge);

    const proposals = forge.commentsOn(1).filter((c) => c.body.includes("/attribute"));
    expect(proposals).toHaveLength(1);
    expect(proposals[0]!.body).toContain(x.slice(0, 12));
    expect(proposals[0]!.body).toContain("#7");
    expect(await store.listAttributions("app")).toEqual([expect.objectContaining({ status: "proposed", introducing_sha: x, change_request: 7 })]);
  });
});
