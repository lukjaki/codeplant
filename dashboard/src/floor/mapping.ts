import { STATIONS, type JobState, type Station } from "../types.ts";

/**
 * Where a job in a given state sits on the floor. This is the table in docs/api.md
 * ("Stations on the factory floor"), verbatim.
 */
export type Placement =
  | { kind: "working"; station: Station }
  | { kind: "waiting"; station: Station } // at the machine's edge, shown in the holding bay
  | { kind: "queued"; station: Station }
  | { kind: "escalated" } // machine = last state before escalation, plus the holding bay
  | { kind: "exit" }
  | { kind: "removed" };

export function placementOf(state: JobState): Placement {
  switch (state) {
    case "grilling":
      return { kind: "working", station: "grill" };
    case "awaiting_reply":
    case "awaiting_approval":
      return { kind: "waiting", station: "grill" };
    case "reproducing":
      return { kind: "working", station: "reproduce" };
    case "awaiting_repro_confirmation":
      return { kind: "waiting", station: "reproduce" };
    case "planning":
      return { kind: "working", station: "plan" };
    case "awaiting_plan_approval":
    // a flag-removal job waiting for /release; release sends it to planning
    case "awaiting_release":
      return { kind: "waiting", station: "plan" };
    case "implementing":
      return { kind: "working", station: "implement" };
    case "verifying":
      return { kind: "working", station: "verify" };
    case "reviewing":
      return { kind: "working", station: "review" };
    case "shipping":
      return { kind: "working", station: "ship" };
    case "in_review":
      return { kind: "waiting", station: "ship" };
    case "queued_for_merge":
      return { kind: "queued", station: "merge_queue" };
    case "escalated":
      return { kind: "escalated" };
    case "done":
    case "merged":
      return { kind: "exit" };
    case "abandoned":
    case "declined":
      return { kind: "removed" };
  }
}

/** The machine a state belongs to, or null for escalated/terminal states. */
export function stationOfState(state: JobState): Station | null {
  const p = placementOf(state);
  return "station" in p ? p.station : null;
}

/** True when the job waits on a human and sits in the holding bay. */
export function inHoldingBay(state: JobState): boolean {
  const k = placementOf(state).kind;
  return k === "waiting" || k === "escalated";
}

export function stationIndex(s: Station): number {
  return STATIONS.indexOf(s);
}

export type Direction = "forward" | "backward" | "none";

/** Direction of travel between two machines; backward means a repair loop. */
export function moveDirection(from: Station | null, to: Station | null): Direction {
  if (from === null || to === null) return "none";
  const d = stationIndex(to) - stationIndex(from);
  return d > 0 ? "forward" : d < 0 ? "backward" : "none";
}

/**
 * Is this `state` transition a repair loop (target earlier in the line than source)?
 * `escalatedAt` is the machine the job was escalated at, used when `from` is `escalated`.
 */
export function isRepairLoop(from: JobState, to: JobState, escalatedAt: Station | null = null): boolean {
  const a = from === "escalated" ? escalatedAt : stationOfState(from);
  return moveDirection(a, stationOfState(to)) === "backward";
}
