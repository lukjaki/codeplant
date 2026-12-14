import { applyEvent, emptyFloor, type FloorState } from "./reducer.ts";
import { isRepairLoop } from "./floor/mapping.ts";
import type { JobEvent, JobState, JobSummary } from "./types.ts";

/**
 * Replay derives each event's job snapshot by folding events onto job summaries,
 * then feeds the same reducer the live view uses.
 */

export type Summaries = Record<string, JobSummary>;

function ticketNumber(e: JobEvent): number {
  const t = e.data["ticket"];
  if (typeof t === "number") return t;
  if (t && typeof t === "object" && typeof (t as { number?: unknown }).number === "number") return (t as { number: number }).number;
  const m = /(\d+)(?:\D*)$/.exec(e.job_id);
  return m ? Number(m[1]) : 0;
}

function baseSummary(e: JobEvent): JobSummary {
  const wt = e.data["work_type"];
  return {
    id: e.job_id,
    project_id: e.project_id,
    ticket_number: ticketNumber(e),
    state: "grilling",
    work_type: wt === "bug" || wt === "feature" ? wt : null,
    parent_job_id: null,
    repair_attempts: 0,
    cost_usd: 0,
    cr_url: null,
    escalation_reason: null,
    created_at: e.ts,
    updated_at: e.ts,
  };
}

/** Fold one event onto the summaries map. Returns a new map; the input is untouched. */
export function foldEvent(summaries: Summaries, e: JobEvent): Summaries {
  const out: Summaries = { ...summaries };
  const prev = summaries[e.job_id] ?? baseSummary(e);
  const s: JobSummary = { ...prev, updated_at: e.ts };
  switch (e.type) {
    case "state": {
      const from = e.data["from"] as JobState;
      const to = e.data["to"] as JobState;
      if (to === "reproducing") s.work_type = "bug";
      else if (to === "planning" && s.work_type === null) s.work_type = "feature"; // no reproduce step: a feature
      if (isRepairLoop(from, to)) s.repair_attempts += 1;
      if (from === "escalated" && to !== "escalated") s.escalation_reason = null;
      if (typeof e.data["cr_url"] === "string") s.cr_url = e.data["cr_url"] as string;
      s.state = to;
      break;
    }
    case "agent_run": {
      const c = e.data["costUsd"];
      if (typeof c === "number") s.cost_usd = Math.round((s.cost_usd + c) * 1e4) / 1e4;
      break;
    }
    case "escalated":
      s.escalation_reason = typeof e.data["reason"] === "string" ? (e.data["reason"] as string) : s.escalation_reason;
      break;
    case "split": {
      const children = Array.isArray(e.data["children"]) ? (e.data["children"] as unknown[]).map(String) : [];
      for (const id of children) {
        if (!out[id]) out[id] = { ...s, id, parent_job_id: e.job_id, repair_attempts: 0, cost_usd: 0, created_at: e.ts };
      }
      break;
    }
  }
  out[e.job_id] = s;
  return out;
}

export interface ReplayCursor {
  summaries: Summaries;
  floor: FloorState;
  /** Number of events applied so far. */
  index: number;
}

export function startCursor(): ReplayCursor {
  return { summaries: {}, floor: emptyFloor(), index: 0 };
}

/** Apply events[cursor.index .. target) to the cursor. Rewinds from the start when target < index. */
export function advance(cursor: ReplayCursor, events: JobEvent[], target: number): ReplayCursor {
  let c = target < cursor.index ? startCursor() : cursor;
  let { summaries, floor } = c;
  const end = Math.min(target, events.length);
  for (let i = c.index; i < end; i++) {
    const e = events[i]!;
    summaries = foldEvent(summaries, e);
    floor = applyEvent(floor, { event: e, job: summaries[e.job_id]! });
  }
  c = { summaries, floor, index: Math.max(c.index, end) };
  return c;
}

/** Fold a whole event list (convenience for tests and "jump to end"). */
export function foldAll(events: JobEvent[]): ReplayCursor {
  return advance(startCursor(), events, events.length);
}

/** Number of events whose timestamp is <= t (ms since epoch). Events must be in seq order. */
export function indexAtTime(events: JobEvent[], t: number): number {
  let lo = 0;
  let hi = events.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (Date.parse(events[mid]!.ts) <= t) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

export const REPLAY_SPEEDS = [1, 2, 4, 8, 16, 32] as const;
