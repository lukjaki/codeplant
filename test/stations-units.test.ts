import { describe, expect, it } from "vitest";
import { addedLines, diffCoverage, diffLines, findSecrets, findSuspicious, newDependencies, parseLcov, weakenedTests } from "../src/diff.js";
import { bisectIntroducing, classifyProbe, type ProbeResult, parseAttribute } from "../src/engine/attribution.js";
import * as attribution from "../src/engine/attribution.js";
import { priority } from "../src/engine/engine.js";
import { commandTransition } from "../src/engine/human.js";
import { buildLedger } from "../src/ledger.js";
import { EncryptedFileSecretProvider, EnvSecretProvider } from "../src/secrets.js";
import { newJob } from "../src/store/types.js";
import { tempDir } from "./helpers.js";
import { join } from "node:path";

const DIFF = `diff --git a/src/a.ts b/src/a.ts
--- a/src/a.ts
+++ b/src/a.ts
@@ -1,0 +2,2 @@
+const token = "ghp_${"a".repeat(36)}";
+eval(x);
diff --git a/test/a.test.ts b/test/a.test.ts
--- a/test/a.test.ts
+++ b/test/a.test.ts
@@ -3,1 +3,0 @@
-  expect(a()).toBe(1);
`;

describe("diff hygiene", () => {
  it("finds added lines, secrets, suspicious code and weakened tests", () => {
    expect([...addedLines(DIFF).get("src/a.ts")!]).toEqual([2, 3]);
    const lines = diffLines(DIFF);
    expect(findSecrets(lines)).toEqual(["GitHub token in src/a.ts", "hard-coded credential in src/a.ts"]);
    expect(findSuspicious(lines)).toEqual(["dynamic code evaluation in src/a.ts"]);
    expect(weakenedTests(lines)).toEqual(["test/a.test.ts: 1 assertion line(s) removed"]);
  });

  it("computes diff coverage from lcov, ignoring non-instrumentable lines and tests", () => {
    const lcov = parseLcov("SF:/repo/src/a.ts\nDA:2,1\nDA:3,0\nend_of_record\n", "/repo");
    const cov = diffCoverage(addedLines(DIFF), lcov);
    expect(cov).toEqual({ instrumentable: 2, covered: 1, uncovered: [{ file: "src/a.ts", line: 3 }] });
  });

  it("lists new dependencies", () => {
    expect(newDependencies('{"dependencies":{"a":"1"}}', '{"dependencies":{"a":"1","b":"2"},"devDependencies":{"c":"1"}}')).toEqual(["b", "c"]);
  });
});

describe("attribution", () => {
  it("bisects to the first failing commit and is inconclusive when the window starts broken", async () => {
    // Boolean view of the three-result bisect: true is bad, false is good; the result is the blamed sha or null.
    const bisectIntroducing = async (repo: string, commits: string[], fails: (s: string) => Promise<boolean>) =>
      (await attribution.bisectIntroducing(repo, commits, async (s) => ((await fails(s)) ? "bad" : "good"))).sha;
    const commits = ["c0", "c1", "c2", "c3", "c4", "c5"];
    const bad = new Set(["c3", "c4", "c5"]);
    const probed: string[] = [];
    const fails = async (s: string) => (probed.push(s), bad.has(s));
    expect(await bisectIntroducing("", commits, fails)).toBe("c3");
    expect(probed.length).toBeLessThanOrEqual(4);
    expect(await bisectIntroducing("", commits, async () => true)).toBeNull();
  });

  it("bisects with the three-result probe to the first failing commit and is unknown when the window starts broken", async () => {
    const commits = ["c0", "c1", "c2", "c3", "c4", "c5"];
    const bad = new Set(["c3", "c4", "c5"]);
    const probed: string[] = [];
    const probe = async (s: string): Promise<ProbeResult> => (probed.push(s), bad.has(s) ? "bad" : "good");
    expect(await bisectIntroducing("", commits, probe)).toEqual({ sha: "c3" });
    expect(probed.length).toBeLessThanOrEqual(4);
    expect(await bisectIntroducing("", commits, async () => "bad")).toEqual({ sha: null, reason: expect.stringMatching(/\S/) });
  });

  const exit = (code: number | null, stdout = "", timedOut = false) => ({ code, stdout, stderr: "", timedOut, durationMs: 1 });
  const fake = (results: Record<string, ProbeResult>) => async (s: string) => results[s]!;

  it("AC-1 classifies a non-zero exit without the expected failure as skipped", () => {
    expect(classifyProbe(null, exit(1, 'no test name contains "AC-1"'), "AC-1 add returned -1")).toBe("skipped");
  });

  it("AC-2 classifies exit 0 as good and the expected failure as bad", () => {
    expect(classifyProbe(null, exit(0, "ok"), "AC-1 add returned -1")).toBe("good");
    expect(classifyProbe(exit(0), exit(1, "FAIL AC-1 add returned -1"), "AC-1 add returned -1")).toBe("bad");
  });

  it("AC-3 classifies a probe with a failed install as skipped", () => {
    expect(classifyProbe(exit(1), exit(0), "AC-1 add returned -1")).toBe("skipped");
    expect(classifyProbe(exit(1), exit(1, "AC-1 add returned -1"), "AC-1 add returned -1")).toBe("skipped");
    expect(classifyProbe(exit(null, "", true), exit(0), "AC-1 add returned -1")).toBe("skipped");
  });

  it("AC-4 classifies a timed-out test_select as skipped", () => {
    expect(classifyProbe(null, exit(null, "AC-1 add returned -1", true), "AC-1 add returned -1")).toBe("skipped");
  });

  it("AC-5 is unknown when no commit before the first bad commit is good", async () => {
    const r = await bisectIntroducing("", ["c0", "c1", "c2", "c3"], fake({ c0: "skipped", c1: "skipped", c2: "bad", c3: "bad" }));
    expect(r).toEqual({ sha: null, reason: expect.stringMatching(/\S/) });
  });

  it("AC-6 is unknown when skipped commits sit between the last good and first bad commit", async () => {
    const r = await bisectIntroducing("", ["c0", "c1", "c2", "c3"], fake({ c0: "good", c1: "skipped", c2: "skipped", c3: "bad" }));
    expect(r).toEqual({ sha: null, reason: expect.stringMatching(/\S/) });
  });

  it("AC-7 blames c3 when a skipped commit lies below a good commit", async () => {
    const results: Record<string, ProbeResult> = { c0: "good", c1: "skipped", c2: "good", c3: "bad", c4: "bad", c5: "bad" };
    expect(await bisectIntroducing("", Object.keys(results), fake(results))).toEqual({ sha: "c3" });
  });

  it("parses /attribute arguments", () => {
    expect(parseAttribute("#12 implementation-bug")).toEqual({ reject: false, number: 12, cause: "implementation-bug" });
    expect(parseAttribute("none")).toEqual({ reject: true });
    expect(parseAttribute("test-gap")).toEqual({ reject: false, number: null, cause: "test-gap" });
    expect(parseAttribute("#3 bogus")).toBeNull();
  });
});

describe("human commands", () => {
  const job = (state: Parameters<typeof newJob>[3] extends infer I ? (I extends { state?: infer S } ? S : never) : never, extra = {}) =>
    newJob("p", 1, "now", { state, spec_hash: "h", ...extra });

  it("routes approval by work type and handles repro confirmation", () => {
    expect(commandTransition(job("awaiting_approval", { work_type: "bug" }), { name: "approve-spec", arg: "" })?.state).toBe("reproducing");
    expect(commandTransition(job("awaiting_approval", { work_type: "feature" }), { name: "approve-spec", arg: "" })).toMatchObject({
      state: "planning",
      patch: { approved_spec_hash: "h" },
    });
    expect(commandTransition(job("awaiting_repro_confirmation"), { name: "confirm-repro", arg: "" })?.state).toBe("planning");
    expect(commandTransition(job("awaiting_repro_confirmation"), { name: "approve-plan", arg: "" })).toBeNull();
  });

  it("re-opens the approved spec of an escalated job with /revise, but not for split children", () => {
    const t = commandTransition(job("escalated", { approved_spec_hash: "h", repair_attempts: 3 }), { name: "revise", arg: "make AC-4 a regression test" });
    expect(t).toMatchObject({ state: "grilling", patch: { approved_spec_hash: null, repair_attempts: 0, escalation_reason: null } });
    expect(t?.patch?.note).toContain("make AC-4 a regression test");
    expect(commandTransition(job("escalated", { parent_job_id: "p-1" }), { name: "revise", arg: "x" })).toBeNull();
    expect(commandTransition(job("escalated", { spec_hash: null }), { name: "revise", arg: "x" })).toBeNull();
  });

  it("starts removing a feature flag only on /release, and only while waiting for it", () => {
    expect(commandTransition(job("awaiting_release", { flag_removal: true }), { name: "release", arg: "" })?.state).toBe("planning");
    expect(commandTransition(job("awaiting_release"), { name: "approve-plan", arg: "" })).toBeNull();
    expect(commandTransition(job("awaiting_plan_approval"), { name: "release", arg: "" })).toBeNull();
    expect(commandTransition(job("awaiting_release"), { name: "abandon", arg: "" })?.state).toBe("abandoned");
  });
});

describe("scheduler priority", () => {
  it("prefers repairs, then later stages", () => {
    const ship = newJob("p", 1, "t", { state: "shipping" });
    const grill = newJob("p", 2, "t", { state: "grilling" });
    const repair = newJob("p", 3, "t", { state: "implementing", repair_attempts: 1 });
    expect([grill, ship, repair].sort((a, b) => priority(a) - priority(b)).map((j) => j.ticket_number)).toEqual([3, 1, 2]);
  });
});

describe("ledger", () => {
  it("compares escape rates for factory and human change requests", () => {
    const row = (number: number, is_factory: boolean, is_revert = false) => ({
      project_id: "p",
      number,
      title: "",
      author: "",
      merged_at: "",
      head_ref: "",
      is_factory,
      is_revert,
      reverts_number: null,
    });
    const attr = (cr: number, kind: "defect" | "revert", is_factory: boolean, cause: "test-gap" | null = null) => ({
      project_id: "p",
      source: `s${cr}${kind}`,
      kind,
      change_request: cr,
      introducing_sha: null,
      is_factory,
      cause,
      status: "confirmed" as const,
      confirmed_by: "a",
      created_at: "",
    });
    const l = buildLedger([row(1, true), row(2, true), row(3, false), row(4, false, true)], [attr(1, "defect", true, "test-gap"), attr(3, "revert", false)], []);
    expect(l.groups).toEqual([
      { group: "human", merged: 1, reverted: 1, defects: 0, escapeRate: 1 },
      { group: "factory", merged: 2, reverted: 0, defects: 1, escapeRate: 0.5 },
    ]);
    expect(l.causes).toEqual({ "test-gap": 1 });
  });
});

describe("secrets", () => {
  it("reads project-scoped env secrets", async () => {
    const p = new EnvSecretProvider({ CODEPLANT_MY_APP_FORGE_TOKEN: "t" });
    expect(await p.get("my-app", "forge_token")).toBe("t");
  });

  it("round-trips the encrypted file and refuses a wrong key", async () => {
    const file = join(tempDir(), "s.enc");
    const p = new EncryptedFileSecretProvider(file, "master");
    await p.set!("app", "forge_token", "secret-value");
    expect(await p.get("app", "forge_token")).toBe("secret-value");
    expect(await p.list!("app")).toEqual(["forge_token"]);
    await expect(new EncryptedFileSecretProvider(file, "wrong").get("app", "forge_token")).rejects.toThrow();
  });
});
