import { describe, expect, it } from "vitest";
import { age, alarmsOf, firstOut, handoverOf, operationsOrder, priorityOf, shiftStart, statusText, yourMove } from "../src/ops.ts";
import { summary } from "./helpers.ts";

const at = (min: number) => new Date(Date.UTC(2026, 0, 1, 10, min)).toISOString();

describe("priorityOf", () => {
  it("is P1 only for escalated and P2 for every state that waits on a human", () => {
    expect(priorityOf("escalated")).toBe("p1");
    for (const s of ["awaiting_reply", "awaiting_approval", "awaiting_repro_confirmation", "awaiting_plan_approval", "in_review"] as const) {
      expect(priorityOf(s)).toBe("p2");
    }
    expect(priorityOf("implementing")).toBe("running");
    expect(priorityOf("queued_for_merge")).toBe("queued");
    expect(priorityOf("merged")).toBe("done");
  });
});

describe("operationsOrder", () => {
  it("sorts P1, then P2, then running, then queued, then done; oldest first within a priority", () => {
    const jobs = [
      summary("j1", "implementing", { updated_at: at(1) }),
      summary("j2", "awaiting_approval", { updated_at: at(9) }),
      summary("j3", "merged", { updated_at: at(2) }),
      summary("j4", "escalated", { updated_at: at(8) }),
      summary("j5", "awaiting_reply", { updated_at: at(3) }),
      summary("j6", "queued_for_merge", { updated_at: at(0) }),
      summary("j7", "merged", { updated_at: at(7) }),
    ];
    expect(operationsOrder(jobs).map((j) => j.id)).toEqual(["j4", "j5", "j2", "j1", "j6", "j7", "j3"]);
  });
});

describe("labels", () => {
  it("names repairs and the human's move", () => {
    expect(statusText(summary("j1", "implementing", { repair_attempts: 2 }))).toBe("REPAIR 2/3");
    expect(statusText(summary("j1", "escalated"))).toBe("TRIPPED");
    expect(yourMove(summary("j1", "awaiting_approval"))).toBe("Approve spec");
    expect(yourMove(summary("j1", "planning"))).toBeNull();
  });
  it("formats ages compactly", () => {
    const now = Date.parse(at(0));
    expect(age(at(0), now + 9 * 60000)).toBe("9m");
    expect(age(at(0), now + 134 * 60000)).toBe("2h 14m");
    expect(age(at(0), now + 30000)).toBe("30s");
  });
});

describe("alarms", () => {
  it("lists only P1 and P2, and marks the oldest unacknowledged P1 as first out", () => {
    const jobs = [
      summary("j1", "escalated", { updated_at: at(5) }),
      summary("j2", "escalated", { updated_at: at(2) }),
      summary("j3", "awaiting_reply", { updated_at: at(1) }),
      summary("j4", "planning"),
    ];
    const alarms = alarmsOf(jobs);
    expect(alarms.map((a) => [a.jobId, a.priority])).toEqual([
      ["j2", "p1"],
      ["j1", "p1"],
      ["j3", "p2"],
    ]);
    expect(firstOut(alarms, new Set())).toBe(alarms[0]!.key);
    expect(firstOut(alarms, new Set([alarms[0]!.key]))).toBe(alarms[1]!.key);
    expect(firstOut(alarms, new Set([alarms[0]!.key, alarms[1]!.key]))).toBeNull();
  });
  it("re-arms when the same job trips again", () => {
    const a = alarmsOf([summary("j1", "escalated", { updated_at: at(1) })])[0]!;
    const b = alarmsOf([summary("j1", "escalated", { updated_at: at(9) })])[0]!;
    expect(a.key).not.toBe(b.key);
  });
});

describe("handoverOf", () => {
  it("counts what shipped, tripped, repairs and spend since the shift began", () => {
    const since = Date.parse(at(0));
    const before = new Date(since - 60000).toISOString();
    const jobs = [
      summary("j24", "merged", { updated_at: at(30), cost_usd: 1.5 }),
      summary("j3", "merged", { updated_at: before, cost_usd: 9 }),
      summary("j9", "escalated", { updated_at: before }),
      summary("j19", "awaiting_approval", { updated_at: at(5), cost_usd: 0.5 }),
      summary("j23", "implementing", { updated_at: before, repair_attempts: 1 }),
    ];
    expect(handoverOf(jobs, since)).toEqual({ tripped: [9], shipped: [24], waiting: 1, repairs: 1, spentUsd: 2 });
  });
});

describe("shiftStart", () => {
  it("starts at 08:00 or 20:00 local time", () => {
    const d = (h: number) => new Date(2026, 0, 2, h, 30).getTime();
    expect(new Date(shiftStart(d(10))).getHours()).toBe(8);
    expect(new Date(shiftStart(d(21))).getHours()).toBe(20);
    expect(new Date(shiftStart(d(3))).getDate()).toBe(1);
  });
});
