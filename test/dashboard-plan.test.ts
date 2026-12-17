import { readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { chartModel, estimateLabel, planProjects, STAGES, stageOf } from "../dashboard/src/plan.ts";
import type { JobSummary, PlanLayout } from "../dashboard/src/types.ts";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

const H = 3_600_000;
const t = (h: number) => new Date(Date.parse("2026-12-10T22:00:00Z") + h * H).toISOString();
const job = (id: string, ticket: number, state: JobSummary["state"], parent: string | null = null, depends_on: string[] = []) =>
  ({ id, ticket_number: ticket, state, parent_job_id: parent, depends_on });

/** A layout with ticket 1 (no split) and ticket 2 split into parts b and c (c depends on b, listed first). */
const layout: PlanLayout = {
  bars: [
    { job_id: "app-1", state: "implementing", start: t(0), end_low: t(1), end_high: t(3), moved: false },
    { job_id: "app-2-c", state: "awaiting_plan_approval", start: t(3), end_low: t(4), end_high: t(5), moved: true },
    { job_id: "app-2-b", state: "verifying", start: t(0), end_low: t(2), end_high: t(2), moved: false },
  ],
  windows: [{ start: t(0), end: t(8) }],
  window_state: { open: true, today: { start: t(0), end: t(8) }, opensAt: null },
  timezone: "UTC",
  now: t(0.5),
  concurrency: { project_in_use: 2, project_limit: 2, global_in_use: 3, global_limit: 4 },
};
const jobs = [job("app-1", 1, "implementing"), job("app-2", 2, "awaiting_release"), job("app-2-c", 2, "awaiting_plan_approval", "app-2", ["app-2-b"]), job("app-2-b", 2, "verifying", "app-2")];

describe("dashboard plan chart (flag production_plan)", () => {
  let server: CodeplantServer | undefined;
  afterEach(async () => {
    await server?.stop();
    server = undefined;
  });

  it("AC-28 one row per ticket with the split parts as sub-rows", () => {
    setFlag("production_plan", true);
    const m = chartModel(layout, jobs);
    expect(m.rows.map((r) => r.label)).toEqual(["#1", "#2"]);
    expect(m.rows[0]!.bar?.job_id).toBe("app-1");
    expect(m.rows[0]!.parts).toEqual([]);
    expect(m.rows[1]!.bar).toBeNull();
    expect(m.rows[1]!.parts.map((p) => p.job_id)).toEqual(["app-2-b", "app-2-c"]);
    expect(m.rows[1]!.parts[1]!.moved).toBe(true);
  });

  it("AC-28 split parts stay sub-rows of the parent ticket when they have their own ticket number or are missing from the jobs", () => {
    setFlag("production_plan", true);
    const own = [job("app-1", 1, "implementing"), job("app-2", 2, "awaiting_release"), job("app-2-c", 12, "awaiting_plan_approval", "app-2", ["app-2-b"]), job("app-2-b", 11, "verifying", "app-2")];
    const m = chartModel(layout, own);
    expect(m.rows.map((r) => r.label)).toEqual(["#1", "#2"]);
    expect(m.rows[1]!.parts.map((p) => p.job_id)).toEqual(["app-2-b", "app-2-c"]);
    // the bars carry their ticket and parent, so the jobs list is optional
    const carried: PlanLayout = {
      ...layout,
      bars: layout.bars.map((b) => ({ ...b, ticket_number: b.job_id === "app-1" ? 1 : 2, parent_job_id: b.job_id === "app-1" ? null : "app-2" })),
    };
    expect(chartModel(carried, []).rows.map((r) => [r.label, r.parts.length])).toEqual([["#1", 0], ["#2", 2]]);
  });

  it("AC-28 bars are coloured by stage: plan, implement, verify, review, waiting for a human", () => {
    setFlag("production_plan", true);
    expect(STAGES).toEqual(["plan", "implement", "verify", "review", "human"]);
    expect(["grilling", "planning", "reproducing"].map((s) => stageOf(s as JobSummary["state"]))).toEqual(["plan", "plan", "plan"]);
    expect(stageOf("implementing")).toBe("implement");
    expect(stageOf("verifying")).toBe("verify");
    expect(stageOf("reviewing")).toBe("review");
    for (const s of ["awaiting_plan_approval", "awaiting_reply", "in_review", "escalated"] as const) expect(stageOf(s)).toBe("human");
    const m = chartModel(layout, jobs);
    expect([m.rows[0]!.bar!.stage, ...m.rows[1]!.parts.map((p) => p.stage)]).toEqual(["implement", "verify", "human"]);
  });

  it("AC-28 each bar shows its range labelled as an estimate", () => {
    setFlag("production_plan", true);
    expect(estimateLabel(t(0), t(1), t(3))).toBe("est. 1h–3h");
    expect(estimateLabel(t(0), t(2), t(2))).toBe("est. 2h");
    expect(estimateLabel(t(0), t(1 / 3), t(1))).toBe("est. 20m–1h");
    const m = chartModel(layout, jobs);
    expect(m.rows[0]!.bar!.estimate).toBe("est. 1h–3h");
    expect(m.rows[0]!.bar!.end_low).toBe(Date.parse(t(1)));
    expect(m.rows[0]!.bar!.end_high).toBe(Date.parse(t(3)));
  });

  it("AC-28 the model has the production window and a band of concurrency slots in use", () => {
    setFlag("production_plan", true);
    const m = chartModel(layout, jobs);
    expect(m.windows).toEqual([{ start: Date.parse(t(0)), end: Date.parse(t(8)) }]);
    expect(m.band.map((s) => [s.start, s.end, s.in_use, s.over])).toEqual([
      [Date.parse(t(0)), Date.parse(t(2)), 2, false],
      [Date.parse(t(2)), Date.parse(t(3)), 1, false],
      [Date.parse(t(3)), Date.parse(t(5)), 1, false],
    ]);
    expect([m.project_limit, m.global_in_use, m.global_limit]).toEqual([2, 3, 4]);
  });

  it("AC-28 the dashboard plan types read a real layout response from CodeplantServer", async () => {
    setFlag("production_plan", true);
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      poll_interval_seconds: 3600,
      projects: [{ id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"], timezone: "UTC" }],
    });
    const store = new SqliteStore(":memory:");
    const engine = new Engine({ config, store, forge: () => new FakeForge(), driver: () => new ScriptedDriver({}), now: () => new Date("2026-12-10T14:00:00Z") });
    engine.runUntilIdle = async () => 0;
    server = new CodeplantServer({ config, store, engine, secrets: new EnvSecretProvider({}), dashboardDir: join(root, "none") });
    const { port } = await server.start(0, "127.0.0.1");
    const parent = await store.createJob("app", 7, { state: "awaiting_release" });
    const b = await store.createJob("app", 7, { id: "app-7-b", state: "awaiting_plan_approval", parent_job_id: parent.id });
    const c = await store.createJob("app", 7, { id: "app-7-c", state: "awaiting_plan_approval", parent_job_id: parent.id, depends_on: [b.id] });
    await store.savePlan("app", { order: [c.id, b.id], window: { start: "22:00", end: "06:00" } });
    const body = (await (await fetch(`http://127.0.0.1:${port}/api/projects/app/plan/layout`)).json()) as PlanLayout;
    const all = (await (await fetch(`http://127.0.0.1:${port}/api/jobs?all=1`)).json()) as JobSummary[];
    const m = chartModel(body, all);
    expect(m.rows).toHaveLength(1);
    expect(m.rows[0]!.parts.map((p) => [p.job_id, p.stage, p.estimate])).toEqual([
      ["app-7-b", "human", "est. 1h–3h"],
      ["app-7-c", "human", "est. 1h–3h"],
    ]);
    expect(m.windows[0]).toEqual({ start: Date.parse("2026-12-10T22:00:00Z"), end: Date.parse("2026-12-11T06:00:00Z") });
    expect(body.concurrency).toEqual({ project_in_use: 0, project_limit: 2, global_in_use: 0, global_limit: 4 });
  });

  it("AC-28 styles.css has a bar colour for each stage, and each colour meets the contrast rule of test/dashboard-nightshift-css.test.ts", () => {
    setFlag("production_plan", true);
    const css = readFileSync(join(import.meta.dirname, "..", "dashboard", "src", "styles.css"), "utf8");
    const lum = (hex: string) => {
      const c = [1, 3, 5].map((i) => Number.parseInt(hex.slice(i, i + 2), 16) / 255).map((v) => (v <= 0.03928 ? v / 12.92 : ((v + 0.055) / 1.055) ** 2.4));
      return 0.2126 * c[0]! + 0.7152 * c[1]! + 0.0722 * c[2]!;
    };
    const colours = new Set<string>();
    for (const s of STAGES) {
      const rule = new RegExp(`\\.plan-bar\\.stage-${s}[^{]*\\{([^}]*)\\}`).exec(css)?.[1];
      expect(rule, s).toBeDefined();
      const bg = /background:\s*(#[0-9a-f]{6})/i.exec(rule!)?.[1];
      expect(bg, s).toBeDefined();
      expect(rule).toContain("color: var(--steel-950)");
      expect((lum(bg!) + 0.05) / (lum("#070706") + 0.05), s).toBeGreaterThanOrEqual(4.5);
      colours.add(bg!.toLowerCase());
    }
    expect(colours.size).toBe(STAGES.length);
  });

  it("AC-28 the plan tab shows only when the plan endpoint answers 200", async () => {
    setFlag("production_plan", true);
    const probe = (ok: string[]) => (id: string) => (ok.includes(id) ? Promise.resolve({}) : Promise.reject(new Error(`GET /api/projects/${id}/plan: 404`)));
    expect(await planProjects(["app", "other"], probe([]))).toEqual([]);
    expect(await planProjects(["app", "other"], probe(["other"]))).toEqual(["other"]);
    const app = readFileSync(join(import.meta.dirname, "..", "dashboard", "src", "App.tsx"), "utf8");
    expect(app).toContain("planProjects(");
    expect(app).toContain("api.plan)");
    expect(app).toMatch(/plannable\.length > 0 && \(\s*<button/);
  });
});
