import { afterEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { setFlag } from "../src/flags.js";
import { extendTonight, formatHm, startNow, windowState } from "../src/plan/window.js";
import { emptyPlan, type ProductionPlan } from "../src/store/types.js";

/** Production window math (ticket #49, flag `production_plan`). */
describe("production window", () => {
  const savedTz = process.env.TZ;
  afterEach(() => {
    if (savedTz === undefined) delete process.env.TZ;
    else process.env.TZ = savedTz;
  });

  const plan = (window: ProductionPlan["window"], extra: Partial<ProductionPlan> = {}): ProductionPlan => ({ ...emptyPlan("app"), window, ...extra });
  const at = (iso: string) => new Date(iso);

  it("AC-11 23:00-01:00 Europe/Warsaw with a UTC clock is open at 23:30 and 00:30 and closed at 01:30", () => {
    setFlag("production_plan", true);
    process.env.TZ = "UTC";
    const p = plan({ start: "23:00", end: "01:00" });
    // December: Warsaw is UTC+1.
    expect(windowState(p, "Europe/Warsaw", at("2026-12-10T22:30:00Z")).open).toBe(true);
    expect(windowState(p, "Europe/Warsaw", at("2026-12-10T23:30:00Z")).open).toBe(true);
    const late = windowState(p, "Europe/Warsaw", at("2026-12-11T00:30:00Z"));
    expect(late.open).toBe(false);
    expect(formatHm(late.opensAt!, "Europe/Warsaw")).toBe("23:00");
  });

  it("AC-12 a project with no timezone uses the server's local time zone", () => {
    setFlag("production_plan", true);
    const project = parseConfig({
      data_dir: "/tmp/x",
      projects: [{ id: "app", repo: "acme/app", local_path: "/tmp/x", trigger_allowlist: ["a"], approvers: ["a"] }],
    }).projects[0]!;
    expect(project.timezone).toBeUndefined();
    const p = plan({ start: "22:00", end: "06:00" });
    process.env.TZ = "America/New_York";
    // 23:30 UTC is 18:30 in New York: closed there, open in UTC.
    const ny = windowState(p, project.timezone, at("2026-12-10T23:30:00Z"));
    expect(ny.open).toBe(false);
    expect(formatHm(ny.opensAt!, project.timezone)).toBe("22:00");
    expect(ny.opensAt!.toISOString()).toBe("2026-12-11T03:00:00.000Z");
    process.env.TZ = "UTC";
    expect(windowState(p, project.timezone, at("2026-12-10T23:30:00Z")).open).toBe(true);
  });

  it("AC-12 an unknown timezone name is rejected in the config", () => {
    expect(() =>
      parseConfig({
        data_dir: "/tmp/x",
        projects: [{ id: "app", repo: "acme/app", local_path: "/tmp/x", trigger_allowlist: ["a"], approvers: ["a"], timezone: "Mars/Base" }],
      }),
    ).toThrow(/IANA/);
  });

  it("AC-13 no window counts as open at any time", () => {
    setFlag("production_plan", true);
    const p = { ...emptyPlan("app"), order: ["app-1"] };
    for (const h of ["00", "06", "14", "22"]) expect(windowState(p, "UTC", at(`2026-12-10T${h}:00:00Z`)).open).toBe(true);
  });

  it("AC-16 start now at 14:00 opens until 06:00 and the next day is 22:00-06:00", () => {
    setFlag("production_plan", true);
    const p = plan({ start: "22:00", end: "06:00" });
    expect(windowState(p, "UTC", at("2026-12-10T14:00:00Z")).open).toBe(false);
    const r = startNow(p, "UTC", at("2026-12-10T14:00:00Z"));
    expect(r).toEqual({ ok: true, override: { start: "2026-12-10T14:00:00.000Z", end: "2026-12-11T06:00:00.000Z" } });
    const started = { ...p, override: r.ok ? r.override : null };
    expect(windowState(started, "UTC", at("2026-12-10T14:00:00Z")).open).toBe(true);
    expect(windowState(started, "UTC", at("2026-12-11T05:59:00Z")).open).toBe(true);
    expect(windowState(started, "UTC", at("2026-12-11T14:00:00Z")).open).toBe(false);
    const next = windowState(started, "UTC", at("2026-12-11T22:30:00Z"));
    expect(next.today).toEqual({ start: at("2026-12-11T22:00:00Z"), end: at("2026-12-12T06:00:00Z") });
  });

  it("AC-17 extend to 08:00 works, more than 24 hours or before 06:00 is refused, and the next window ends at 06:00", () => {
    setFlag("production_plan", true);
    const p = plan({ start: "22:00", end: "06:00" });
    const now = at("2026-12-10T14:00:00Z");
    const r = extendTonight(p, "UTC", now, "08:00");
    expect(r).toEqual({ ok: true, override: { start: "2026-12-10T22:00:00.000Z", end: "2026-12-11T08:00:00.000Z" } });
    expect(extendTonight(p, "UTC", now, "2026-12-11T22:30:00Z").ok).toBe(false);
    expect(extendTonight(p, "UTC", now, "05:00").ok).toBe(false);
    const extended = { ...p, override: r.ok ? r.override : null };
    expect(windowState(extended, "UTC", at("2026-12-11T07:30:00Z")).open).toBe(true);
    expect(windowState(extended, "UTC", at("2026-12-11T08:30:00Z")).open).toBe(false);
    expect(windowState(extended, "UTC", at("2026-12-11T23:00:00Z")).today!.end).toEqual(at("2026-12-12T06:00:00Z"));
  });
});
