import { beforeEach, describe, expect, it } from "vitest";
import { applyEvent, emptyFloor, escalatedStations, floorFromJobs, stationCounts, visibleCrates, type FloorState } from "../src/reducer.ts";
import { crateTargets, calloutText, exitPoint, machineSlot, truncate } from "../src/floor/layout.ts";
import { canOperate } from "../src/auth.ts";
import { ev, resetSeq, st, summary } from "./helpers.ts";

beforeEach(resetSeq);

describe("applyEvent", () => {
  it("a new job spawns at intake and moves forward to its machine", () => {
    const s = applyEvent(emptyFloor(), { event: ev("j1", "intake", { ticket: 1 }), job: summary("j1", "grilling") });
    const c = s.crates["j1"]!;
    expect(c.station).toBe("grill");
    expect(c.status).toBe("working");
    expect(c.move).toMatchObject({ from: "intake", to: "grill", direction: "forward" });
    expect(s.lastSeq).toBe(1);
  });

  it("is pure and ignores already-applied events", () => {
    const s0 = emptyFloor();
    const e = ev("j1", "intake");
    const s1 = applyEvent(s0, { event: e, job: summary("j1", "grilling") });
    expect(s0.crates).toEqual({});
    expect(applyEvent(s1, { event: e, job: summary("j1", "planning") })).toBe(s1);
  });

  it("detects a repair loop and moves backwards", () => {
    let s = floorFromJobs([summary("j1", "verifying")]);
    s = applyEvent(s, { event: st("j1", "verifying", "implementing"), job: summary("j1", "implementing", { repair_attempts: 1 }) });
    expect(s.crates["j1"]!.move).toMatchObject({ from: "verify", to: "implement", direction: "backward" });
    s = applyEvent(s, { event: st("j1", "implementing", "verifying"), job: summary("j1", "verifying") });
    expect(s.crates["j1"]!.move!.direction).toBe("forward");
  });

  it("non-state events keep the last move", () => {
    let s = floorFromJobs([summary("j1", "verifying")]);
    s = applyEvent(s, { event: st("j1", "verifying", "implementing"), job: summary("j1", "implementing") });
    const move = s.crates["j1"]!.move;
    s = applyEvent(s, { event: ev("j1", "agent_run", { costUsd: 0.2 }), job: summary("j1", "implementing", { cost_usd: 0.2 }) });
    expect(s.crates["j1"]!.move).toBe(move);
    expect(s.crates["j1"]!.job.cost_usd).toBe(0.2);
  });

  it("waiting states put the crate in the holding bay at its machine", () => {
    let s = floorFromJobs([summary("j1", "planning")]);
    s = applyEvent(s, { event: st("j1", "planning", "awaiting_plan_approval"), job: summary("j1", "awaiting_plan_approval") });
    expect(s.crates["j1"]).toMatchObject({ station: "plan", inBay: true, status: "waiting" });
    expect(s.crates["j1"]!.move).toMatchObject({ fromBay: false, toBay: true, direction: "none" });
  });

  it("escalation lights the machine of the last state and parks the crate in the bay", () => {
    let s = floorFromJobs([summary("j1", "verifying")]);
    s = applyEvent(s, {
      event: st("j1", "verifying", "escalated"),
      job: summary("j1", "escalated", { escalation_reason: "repair budget exhausted" }),
    });
    expect(s.crates["j1"]).toMatchObject({ station: "verify", inBay: true, status: "escalated" });
    expect([...escalatedStations(s)]).toEqual(["verify"]);
    // a following `escalated` event keeps the same machine
    s = applyEvent(s, { event: ev("j1", "escalated", { reason: "x" }), job: summary("j1", "escalated") });
    expect(s.crates["j1"]!.station).toBe("verify");
    // resuming to an earlier machine is a repair loop
    s = applyEvent(s, { event: st("j1", "escalated", "implementing"), job: summary("j1", "implementing") });
    expect(s.crates["j1"]!.move).toMatchObject({ from: "verify", to: "implement", direction: "backward", fromBay: true, toBay: false });
    expect(escalatedStations(s).size).toBe(0);
  });

  it("merged and done exit at the end; abandoned and declined are removed in place", () => {
    let s = floorFromJobs([summary("j1", "queued_for_merge"), summary("j2", "grilling"), summary("j3", "implementing")]);
    s = applyEvent(s, { event: st("j1", "queued_for_merge", "merged"), job: summary("j1", "merged") });
    s = applyEvent(s, { event: st("j2", "grilling", "declined"), job: summary("j2", "declined") });
    s = applyEvent(s, { event: st("j3", "implementing", "abandoned"), job: summary("j3", "abandoned") });
    expect(s.crates["j1"]).toMatchObject({ status: "exiting", station: null });
    expect(s.crates["j1"]!.move!.direction).toBe("forward");
    expect(s.crates["j2"]).toMatchObject({ status: "removed", station: "grill" });
    expect(s.crates["j3"]).toMatchObject({ status: "removed", station: "implement" });
  });

  it("a merge_queue merged event exits the crate even before the state event", () => {
    let s = floorFromJobs([summary("j1", "queued_for_merge")]);
    s = applyEvent(s, { event: ev("j1", "merge_queue", { action: "merged" }), job: summary("j1", "queued_for_merge") });
    expect(s.crates["j1"]!.status).toBe("exiting");
  });

  it("split forks one crate into several and hides the parent", () => {
    let s = floorFromJobs([summary("j1", "awaiting_plan_approval")]);
    s = applyEvent(s, { event: ev("j1", "split", { children: ["j1a", "j1b"] }), job: summary("j1", "awaiting_plan_approval") });
    expect(s.crates["j1"]!.status).toBe("forked");
    expect(s.crates["j1"]!.children).toEqual(["j1a", "j1b"]);
    expect(s.crates["j1a"]).toMatchObject({ station: "plan", job: { parent_job_id: "j1" } });
    expect(s.crates["j1b"]!.move!.forkedFrom).toBe("j1");
    expect(visibleCrates(s).map((c) => c.id).sort()).toEqual(["j1a", "j1b"]);
    // the parent stays hidden even as its own state changes
    s = applyEvent(s, { event: st("j1", "awaiting_plan_approval", "done"), job: summary("j1", "done") });
    expect(s.crates["j1"]!.status).toBe("forked");
    // children then progress independently with their own snapshots
    s = applyEvent(s, { event: st("j1a", "awaiting_plan_approval", "implementing"), job: summary("j1a", "implementing", { parent_job_id: "j1" }) });
    expect(s.crates["j1a"]!.station).toBe("implement");
  });

  it("initial load relinks split children", () => {
    const s = floorFromJobs([summary("j1", "done"), summary("j1a", "implementing", { parent_job_id: "j1" })]);
    expect(s.crates["j1"]!.children).toEqual(["j1a"]);
  });

  it("counts crates per machine for the queue badge", () => {
    const s: FloorState = floorFromJobs([
      summary("j1", "implementing"),
      summary("j2", "implementing"),
      summary("j3", "awaiting_plan_approval"),
      summary("j4", "queued_for_merge"),
    ]);
    const c = stationCounts(s);
    expect(c.implement).toBe(2);
    expect(c.plan).toBe(0); // waiting crates are in the bay, not queued at the machine
    expect(c.merge_queue).toBe(1);
  });
});

describe("layout", () => {
  it("places crates on machines, in the bay, and at the exit", () => {
    const s = floorFromJobs([summary("j1", "implementing"), summary("j2", "implementing"), summary("j3", "escalated"), summary("j4", "merged")]);
    const t = crateTargets(visibleCrates(s));
    expect(t.get("j1")!.y).toBe(0);
    expect(t.get("j2")!.x).toBeLessThan(t.get("j1")!.x); // queued behind
    expect(t.get("j3")!.y).toBeGreaterThan(3);
    expect(t.get("j4")).toEqual(exitPoint);
  });
  it("truncates callouts", () => {
    expect(truncate("short", 10)).toBe("short");
    expect(truncate("a much longer reason than fits", 10)).toBe("a much lo…");
    const s = floorFromJobs([summary("j42", "escalated", { escalation_reason: "verify failed three times with the same signature" })]);
    const text = calloutText(s.crates["j42"]!, 30);
    expect(text.startsWith("#42 verify failed")).toBe(true);
    expect(text.length).toBeLessThanOrEqual(30);
  });
});

describe("canOperate", () => {
  it("admins anywhere, operators only on their projects, viewers never", () => {
    expect(canOperate({ login: "a", role: "admin", operatorOf: [] }, "p")).toBe(true);
    expect(canOperate({ login: "a", role: "operator", operatorOf: ["p"] }, "p")).toBe(true);
    expect(canOperate({ login: "a", role: "operator", operatorOf: ["q"] }, "p")).toBe(false);
    expect(canOperate({ login: "a", role: "viewer", operatorOf: ["p"] }, "p")).toBe(false);
    expect(canOperate(null, "p")).toBe(false);
  });
});

describe("escalation machine on initial load", () => {
  it("is recovered from the job's events", async () => {
    const { escalationStation, withEscalationStation } = await import("../src/reducer.ts");
    const events = [st("j1", "implementing", "verifying"), st("j1", "verifying", "escalated"), ev("j1", "escalated", { reason: "x" })];
    expect(escalationStation(events)).toBe("verify");
    expect(escalationStation([])).toBeNull();
    let s = floorFromJobs([summary("j1", "escalated")]);
    expect(s.crates["j1"]!.station).toBeNull();
    s = withEscalationStation(s, "j1", "verify");
    expect([...escalatedStations(s)]).toEqual(["verify"]);
  });
});

describe("bay slots", () => {
  it("put waiting crates in front of their machine", () => {
    const s = floorFromJobs([summary("j1", "awaiting_plan_approval"), summary("j2", "in_review")]);
    const t = crateTargets(visibleCrates(s));
    expect(t.get("j1")!.x).toBeCloseTo(machineSlot("plan", 0).x);
    expect(t.get("j2")!.x).toBeCloseTo(machineSlot("ship", 0).x);
    expect(t.get("j1")!.y).toBeGreaterThan(3);
  });
  it("are sticky: a newcomer does not reshuffle existing crates", () => {
    const slots = new Map<string, number>();
    const a = floorFromJobs([summary("j5", "awaiting_approval"), summary("j9", "awaiting_reply")]);
    const t1 = crateTargets(visibleCrates(a), slots);
    expect(t1.get("j5")).not.toEqual(t1.get("j9"));
    const b = floorFromJobs([summary("j1", "awaiting_reply"), summary("j5", "awaiting_approval"), summary("j9", "awaiting_reply")]);
    const t2 = crateTargets(visibleCrates(b), slots);
    expect(t2.get("j5")).toEqual(t1.get("j5"));
    expect(t2.get("j9")).toEqual(t1.get("j9"));
    expect(new Set([...t2.values()].map((p) => `${p.x},${p.y}`)).size).toBe(3);
    // freed slots get reused
    const c = floorFromJobs([summary("j1", "awaiting_reply"), summary("j9", "awaiting_reply"), summary("j7", "awaiting_reply")]);
    const t3 = crateTargets(visibleCrates(c), slots);
    expect(t3.get("j7")).toEqual(t1.get("j5"));
  });
  it("move to the right column when the escalation machine becomes known", async () => {
    const { withEscalationStation } = await import("../src/reducer.ts");
    const slots = new Map<string, number>();
    let s = floorFromJobs([summary("j1", "escalated")]);
    const before = crateTargets(visibleCrates(s), slots).get("j1")!;
    s = withEscalationStation(s, "j1", "verify");
    const after = crateTargets(visibleCrates(s), slots).get("j1")!;
    expect(before.x).not.toBeCloseTo(after.x);
    expect(after.x).toBeCloseTo(machineSlot("verify", 0).x);
  });
});
