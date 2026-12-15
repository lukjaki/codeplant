import { describe, expect, it } from "vitest";
import { inHoldingBay, isRepairLoop, moveDirection, placementOf, stationOfState } from "../src/floor/mapping.ts";
import { JOB_STATES, type JobState } from "../src/types.ts";

// The table in docs/api.md, "Stations on the factory floor".
const TABLE: Record<JobState, { kind: string; station?: string }> = {
  grilling: { kind: "working", station: "grill" },
  awaiting_reply: { kind: "waiting", station: "grill" },
  awaiting_approval: { kind: "waiting", station: "grill" },
  reproducing: { kind: "working", station: "reproduce" },
  awaiting_repro_confirmation: { kind: "waiting", station: "reproduce" },
  planning: { kind: "working", station: "plan" },
  awaiting_plan_approval: { kind: "waiting", station: "plan" },
  awaiting_release: { kind: "waiting", station: "plan" },
  implementing: { kind: "working", station: "implement" },
  verifying: { kind: "working", station: "verify" },
  reviewing: { kind: "working", station: "review" },
  shipping: { kind: "working", station: "ship" },
  in_review: { kind: "waiting", station: "ship" },
  queued_for_merge: { kind: "queued", station: "merge_queue" },
  escalated: { kind: "escalated" },
  done: { kind: "exit" },
  merged: { kind: "exit" },
  abandoned: { kind: "removed" },
  declined: { kind: "removed" },
};

describe("state → location mapping", () => {
  it.each(JOB_STATES.map((s) => [s]))("%s matches docs/api.md", (s) => {
    expect(placementOf(s)).toEqual(TABLE[s]);
  });

  it("holding bay holds exactly the human-waiting and escalated states", () => {
    const bay = JOB_STATES.filter(inHoldingBay);
    expect(bay.sort()).toEqual(
      ["awaiting_reply", "awaiting_approval", "awaiting_repro_confirmation", "awaiting_plan_approval", "awaiting_release", "in_review", "escalated"].sort(),
    );
  });

  it("terminal and escalated states have no station of their own", () => {
    for (const s of ["escalated", "done", "merged", "abandoned", "declined"] as const) expect(stationOfState(s)).toBeNull();
  });
});

describe("repair-loop direction", () => {
  it("verifying → implementing is a repair loop (backwards)", () => {
    expect(isRepairLoop("verifying", "implementing")).toBe(true);
    expect(moveDirection("verify", "implement")).toBe("backward");
  });
  it("reviewing → implementing and in_review → implementing (/fix) go backwards", () => {
    expect(isRepairLoop("reviewing", "implementing")).toBe(true);
    expect(isRepairLoop("in_review", "implementing")).toBe(true);
  });
  it("forward progress is not a repair loop", () => {
    expect(isRepairLoop("implementing", "verifying")).toBe(false);
    expect(isRepairLoop("grilling", "planning")).toBe(false);
    expect(moveDirection("intake", "merge_queue")).toBe("forward");
  });
  it("same-machine transitions (plan revision) do not move", () => {
    expect(isRepairLoop("awaiting_plan_approval", "planning")).toBe(false);
    expect(moveDirection("plan", "plan")).toBe("none");
  });
  it("resuming from escalation uses the escalation machine", () => {
    expect(isRepairLoop("escalated", "implementing", "verify")).toBe(true);
    expect(isRepairLoop("escalated", "verifying", "implement")).toBe(false);
    expect(isRepairLoop("escalated", "implementing", null)).toBe(false);
  });
});
