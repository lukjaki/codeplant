import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { Ctx } from "../src/engine/ctx.js";
import { setFlag } from "../src/flags.js";
import { loadRecipe } from "../src/recipe.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobActivity } from "../src/store/types.js";
import { runBasics, type ShellRun } from "../src/verify.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

const ok: ShellRun = async () => ({ code: 0, stdout: "", stderr: "", timedOut: false, durationMs: 1 });

async function recipe() {
  const { local } = await makeRepo(tempDir(), SAMPLE_REPO);
  const loaded = loadRecipe(local);
  if (!loaded.ok) throw new Error(loaded.errors.join("; "));
  return { dir: local, recipe: loaded.recipe };
}

describe("Verify progress", () => {
  afterEach(() => vi.useRealTimers());

  it("AC-9 runBasics calls onCheck with basics.test before the test command runs", async () => {
    const { dir, recipe: r } = await recipe();
    const order: string[] = [];
    const run: ShellRun = async (command, ...rest) => {
      order.push(`run ${command}`);
      return ok(command, ...rest);
    };
    await runBasics(dir, r, run, async (id) => void order.push(`check ${id}`));
    const test = order.indexOf("check basics.test");
    expect(test).toBeGreaterThanOrEqual(0);
    expect(order[test + 1]).toBe(`run ${r.commands.test}`);
  });

  it("runBasics without onCheck behaves as before", async () => {
    const { dir, recipe: r } = await recipe();
    const checks = await runBasics(dir, r, ok);
    expect(checks.find((c) => c.id === "basics.test")?.result).toBe("pass");
  });

  it("AC-9 with the flag on, while basics.test runs the stored job activity has verify_check basics.test, at equal to the check start, and an action that names basics.test", async () => {
    setFlag("factory_activity", true);
    const { dir, recipe: r } = await recipe();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-01T00:00:00.000Z"));
    const root = tempDir();
    const store = new SqliteStore(":memory:");
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [{ id: "app", forge: "github", repo: "acme/app", local_path: dir, trigger_allowlist: ["alice"], approvers: ["alice"] }],
    });
    const ctx = new Ctx({ config, store, forge: () => new FakeForge(), driver: () => new ScriptedDriver({}) });
    const job = await store.createJob("app", 1, { state: "verifying" });
    let seen: JobActivity | null | undefined;
    let tracked = false;
    let checkStart = "";
    const run: ShellRun = async (command, ...rest) => {
      if (command === r.commands.test) {
        seen = (await store.getJob(job.id))!.activity;
        tracked = ctx.activity.has(job.id);
      }
      return ok(command, ...rest);
    };
    await ctx.trackVerify(job, (onCheck) =>
      runBasics(dir, r, run, async (id) => {
        vi.setSystemTime(Date.now() + 60_000);
        if (id === "basics.test") checkStart = new Date().toISOString();
        await onCheck(id);
      }),
    );
    expect(tracked).toBe(true);
    expect(seen?.verify_check).toBe("basics.test");
    expect(seen?.action).toContain("basics.test");
    expect(seen?.at).toBe(checkStart);
    expect(ctx.activity.has(job.id)).toBe(false);
  });
});
