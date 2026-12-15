import { STATIONS, type Station } from "../types.ts";
import type { Crate } from "../reducer.ts";
import type { Pt } from "./iso.ts";

/** Floor layout in world grid units (x along the belt, y towards the viewer). */
export const MACHINE_GAP = 4;
export const MACHINE_SIZE = 2;
export const BELT_START = -1;
export const BELT_END = 2 + (STATIONS.length - 1) * MACHINE_GAP + MACHINE_SIZE + 3;
export const EXIT_X = BELT_END + 1.5;
/** The bay runs parallel to the line; column i sits in front of machine i. */
export const BAY_COLS = STATIONS.length;
export const BAY_ROWS = 3;
const BAY_CELL = MACHINE_GAP;
const BAY_ROW = 2.4;
export const BAY = { x: 1, y: 3.5, w: BAY_COLS * BAY_CELL, d: 0.9 + BAY_ROWS * BAY_ROW };

/** Machine footprint origin (back corner) for a station. */
export function machineOrigin(s: Station): Pt {
  // machines stand behind the belt; crates being worked sit on the belt in front of them
  return { x: 2 + STATIONS.indexOf(s) * MACHINE_GAP, y: -MACHINE_SIZE - 0.8 };
}

/** Where a crate sits on the belt when it is being worked at a machine (front-centre of the machine). */
export function machineSlot(s: Station, k: number): Pt {
  const o = machineOrigin(s);
  // first crate sits under the machine; further ones queue up behind it on the belt
  return { x: o.x + MACHINE_SIZE / 2 - k * 0.75, y: 0 };
}

export function baySlot(i: number): Pt {
  const col = i % BAY_COLS;
  const row = Math.floor(i / BAY_COLS);
  return { x: BAY.x + BAY_CELL * (col + 0.5), y: BAY.y + 0.9 + row * BAY_ROW };
}

/** Free bay slot closest to the front of `station` (same column first, then neighbours). */
function nearestFreeSlot(station: Station | null, used: Set<number>): number {
  const pref = station ? STATIONS.indexOf(station) : 0;
  let best = -1;
  let bestCost = Infinity;
  for (let i = 0; i < BAY_COLS * BAY_ROWS * 4; i++) {
    if (used.has(i)) continue;
    const col = i % BAY_COLS;
    const row = Math.floor(i / BAY_COLS);
    const cost = Math.abs(col - pref) * 3 + row;
    if (cost < bestCost) {
      best = i;
      bestCost = cost;
    }
  }
  return best;
}

export const exitPoint: Pt = { x: EXIT_X, y: 0 };

/**
 * Target position of every visible crate. Crates at a machine are ordered by ticket. Bay crates
 * sit in front of their machine; slots are sticky: pass the previous assignment and crates keep
 * their slot, newcomers take the nearest free one (one arrival never reshuffles the bay).
 * `baySlots` is updated in place.
 */
export function crateTargets(crates: Crate[], baySlots: Map<string, number> = new Map()): Map<string, Pt> {
  const out = new Map<string, Pt>();
  const byKey = (a: Crate, b: Crate) => a.job.ticket_number - b.job.ticket_number || a.id.localeCompare(b.id);
  const sorted = [...crates].filter((c) => c.status !== "forked").sort(byKey);
  // keyed by job and machine: if the machine changes, the crate moves to its new column
  const key = (c: Crate) => `${c.id}@${c.station ?? ""}`;
  const inBay = new Set(sorted.filter((c) => c.inBay).map(key));
  for (const k of [...baySlots.keys()]) if (!inBay.has(k)) baySlots.delete(k);
  const used = new Set(baySlots.values());
  const perStation = new Map<Station, number>();
  for (const c of sorted) {
    if (c.status === "exiting") {
      out.set(c.id, exitPoint);
    } else if (c.inBay) {
      let slot = baySlots.get(key(c));
      if (slot === undefined) {
        slot = nearestFreeSlot(c.station, used);
        used.add(slot);
        baySlots.set(key(c), slot);
      }
      out.set(c.id, baySlot(slot));
    } else if (c.station) {
      const k = perStation.get(c.station) ?? 0;
      perStation.set(c.station, k + 1);
      out.set(c.id, machineSlot(c.station, k));
    } else {
      out.set(c.id, { x: BELT_START, y: 0 });
    }
  }
  return out;
}

export function truncate(s: string, max: number): string {
  const t = s.replace(/\s+/g, " ").trim();
  return t.length <= max ? t : t.slice(0, Math.max(0, max - 1)).trimEnd() + "…";
}

/** Callout text for a crate in the holding bay. */
export function calloutText(c: Crate, max = 34): string {
  const head = `#${c.job.ticket_number}`;
  if (c.status === "escalated") return `${head} ${truncate(c.job.escalation_reason ?? "escalated", max - head.length - 1)}`;
  const waitingOn: Partial<Record<string, string>> = {
    awaiting_reply: "awaiting reply",
    awaiting_approval: "awaiting spec approval",
    awaiting_repro_confirmation: "confirm repro",
    awaiting_plan_approval: "awaiting plan approval",
    awaiting_release: "ready to release",
    in_review: "in human review",
  };
  return `${head} ${waitingOn[c.job.state] ?? c.job.state}`;
}
