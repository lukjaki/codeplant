import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../dashboard/src/api.ts";
import { reorder, timeAt, windowFromDrag } from "../dashboard/src/plan-edit.ts";

/** Editing the production plan chart (ticket #49, flag `production_plan`). */
describe("production plan editing (dashboard)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("AC-29 reorder moves a dragged bar before the target bar", () => {
    expect(reorder(["a", "b", "c", "d"], "d", "b")).toEqual(["a", "d", "b", "c"]);
    expect(reorder(["a", "b", "c", "d"], "a", "d")).toEqual(["b", "c", "a", "d"]);
    expect(reorder(["a", "b", "c"], "a", null)).toEqual(["b", "c", "a"]);
  });

  it("AC-29 timeAt maps a position on the chart to a time", () => {
    const from = Date.parse("2026-12-10T22:00:00Z");
    const to = Date.parse("2026-12-11T06:00:00Z");
    expect(timeAt(0.5, from, to)).toBe("2026-12-11T02:00:00.000Z");
    expect(timeAt(-1, from, to)).toBe("2026-12-10T22:00:00.000Z");
    expect(timeAt(2, from, to)).toBe("2026-12-11T06:00:00.000Z");
  });

  it("AC-29 timeAt accepts the chart edges as ISO times or dates", () => {
    expect(timeAt(0.25, "2026-12-10T22:00:00Z", "2026-12-11T06:00:00Z")).toBe("2026-12-11T00:00:00.000Z");
    expect(timeAt(0.75, new Date("2026-12-10T22:00:00Z"), new Date("2026-12-11T06:00:00Z"))).toBe("2026-12-11T04:00:00.000Z");
  });

  it("AC-29 windowFromDrag moves the start or end edge to the dropped time as HH:MM in the project timezone", () => {
    const win = { start: "22:00", end: "06:00" };
    expect(windowFromDrag("start", "2026-12-10T21:30:00Z", win, "UTC")).toEqual({ start: "21:30", end: "06:00" });
    expect(windowFromDrag("end", "2026-12-11T07:15:00Z", win, "Europe/Warsaw")).toEqual({ start: "22:00", end: "08:15" });
    expect(windowFromDrag("end", "2026-12-11T00:00:00Z", win, "UTC")).toEqual({ start: "22:00", end: "00:00" });
  });

  it("AC-29 planOrder sends the order and returns the connected items of a 409", async () => {
    const calls: { url: string; init: RequestInit }[] = [];
    let answer = new Response(JSON.stringify({ error: "move these together: b, c", connected: ["b", "c"] }), { status: 409 });
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return answer;
    });
    expect(await api.planOrder("app", ["x", "c", "b"])).toEqual({ ok: false, error: "move these together: b, c", connected: ["b", "c"] });
    expect(calls[0]?.url).toBe("/api/projects/app/plan/order");
    expect(calls[0]?.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]?.init.body))).toEqual({ order: ["x", "c", "b"] });

    answer = new Response(JSON.stringify({ plan: { order: ["b", "c"] }, window_state: { open: false } }), { status: 200 });
    expect(await api.planOrder("app", ["b", "c"])).toMatchObject({ ok: true, plan: { order: ["b", "c"] } });

    answer = new Response(JSON.stringify({ error: "already past the first implement run: x" }), { status: 409 });
    await expect(api.planOrder("app", ["c", "x"])).rejects.toThrow("409");

    answer = new Response("{}", { status: 200 });
    await api.planMove("app", ["b", "c"], "x");
    expect(calls.at(-1)?.url).toBe("/api/projects/app/plan/move");
    expect(JSON.parse(String(calls.at(-1)?.init.body))).toEqual({ job_ids: ["b", "c"], before: "x" });
  });
});
