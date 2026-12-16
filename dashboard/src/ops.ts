import { stationOfState } from "./floor/mapping.ts";
import { STATION_LABELS } from "./floor/art.ts";
import type { FloorState } from "./reducer.ts";
import type { JobState, JobSummary } from "./types.ts";

/**
 * Operations logic for the Night Shift UI (ISA-101 / ISA-18.2 style): colour only for abnormal
 * states. P1 = tripped (escalated), P2 = waiting on a human. Everything else is normal and grey.
 */

export type Priority = "p1" | "p2" | "running" | "queued" | "done";

const WAITING: Partial<Record<JobState, { status: string; move: string }>> = {
  awaiting_reply: { status: "QUESTIONS", move: "Answer on the ticket" },
  awaiting_approval: { status: "SPEC READY", move: "Approve spec" },
  awaiting_repro_confirmation: { status: "CONFIRM REPRO", move: "Confirm repro" },
  awaiting_plan_approval: { status: "PLAN READY", move: "Approve plan" },
  awaiting_release: { status: "READY TO RELEASE", move: "/release to remove the flag" },
  in_review: { status: "IN REVIEW", move: "Review and /merge" },
};

const TERMINAL: JobState[] = ["done", "merged", "abandoned", "declined"];

export function priorityOf(state: JobState): Priority {
  if (state === "escalated") return "p1";
  if (WAITING[state]) return "p2";
  if (TERMINAL.includes(state)) return "done";
  if (state === "queued_for_merge") return "queued";
  return "running";
}

const RANK: Record<Priority, number> = { p1: 0, p2: 1, running: 2, queued: 3, done: 4 };

/** Sorted by who must act (P1, P2, running, queued, done), then oldest first; done jobs newest first. */
export function operationsOrder(jobs: JobSummary[]): JobSummary[] {
  return [...jobs].sort((a, b) => {
    const pa = priorityOf(a.state);
    const pb = priorityOf(b.state);
    if (pa !== pb) return RANK[pa] - RANK[pb];
    const c = pa === "done" ? b.updated_at.localeCompare(a.updated_at) : a.updated_at.localeCompare(b.updated_at);
    return c || a.ticket_number - b.ticket_number || a.id.localeCompare(b.id);
  });
}

/** Short upper-case status for a row or tile. */
export function statusText(job: JobSummary): string {
  if (job.state === "escalated") return "TRIPPED";
  const w = WAITING[job.state];
  if (w) return w.status;
  if (job.state === "implementing" && job.repair_attempts > 0) return `REPAIR ${job.repair_attempts}/3`;
  return job.state.replace(/_/g, " ").toUpperCase();
}

/** What the human should do, or null when nothing is needed. */
export function yourMove(job: JobSummary): string | null {
  if (job.state === "escalated") return "/retry · /replan · /abandon";
  return WAITING[job.state]?.move ?? null;
}

/** The machine a job belongs to, as a label. */
export function stationLabel(job: JobSummary): string {
  if (job.state === "merged" || job.state === "done") return "Shipped";
  const s = stationOfState(job.state);
  return s ? STATION_LABELS[s] : job.state === "escalated" ? "Trip siding" : "—";
}

/** Compact age: 45s, 9m, 2h 14m, 3d 4h. */
export function age(fromIso: string, now: number): string {
  const ms = Math.max(0, now - Date.parse(fromIso));
  const m = Math.floor(ms / 60000);
  if (m < 1) return `${Math.floor(ms / 1000)}s`;
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  if (h < 24) return `${h}h ${String(m % 60).padStart(2, "0")}m`;
  return `${Math.floor(h / 24)}d ${h % 24}h`;
}

export interface Alarm {
  jobId: string;
  ticket: number;
  priority: "p1" | "p2";
  label: string;
  since: string;
  /** Changes whenever the alarm re-fires, so a new trip is unacknowledged again. */
  key: string;
}

/** Standing alarms, highest priority then oldest first. */
export function alarmsOf(jobs: JobSummary[]): Alarm[] {
  return operationsOrder(jobs)
    .filter((j) => {
      const p = priorityOf(j.state);
      return p === "p1" || p === "p2";
    })
    .map((j) => ({
      jobId: j.id,
      ticket: j.ticket_number,
      priority: priorityOf(j.state) as "p1" | "p2",
      label: statusText(j),
      since: j.updated_at,
      key: `${j.id}:${j.state}:${j.updated_at}`,
    }));
}

/** The oldest unacknowledged P1 alarm ("first out"), if any. */
export function firstOut(alarms: Alarm[], acked: ReadonlySet<string>): string | null {
  const p1 = alarms.filter((a) => a.priority === "p1" && !acked.has(a.key));
  if (p1.length === 0) return null;
  return p1.reduce((a, b) => (a.since <= b.since ? a : b)).key;
}

export interface Handover {
  tripped: number[];
  shipped: number[];
  waiting: number;
  repairs: number;
  spentUsd: number;
}

/**
 * What changed since `sinceMs`, from job summaries alone (the floor holds no event history from
 * before the page loaded). Spend is the total cost of jobs touched since then; repairs counts
 * jobs still on the line that needed at least one repair loop.
 */
export function handoverOf(jobs: JobSummary[], sinceMs: number): Handover {
  const touched = jobs.filter((j) => Date.parse(j.updated_at) >= sinceMs);
  const shipped = touched.filter((j) => j.state === "merged" || j.state === "done").map((j) => j.ticket_number);
  const tripped = jobs.filter((j) => j.state === "escalated").map((j) => j.ticket_number);
  const waiting = jobs.filter((j) => priorityOf(j.state) === "p2").length;
  const repairs = jobs.filter((j) => j.repair_attempts > 0 && priorityOf(j.state) === "running").length;
  const spentUsd = touched.reduce((a, j) => a + j.cost_usd, 0);
  return { tripped: tripped.sort((a, b) => a - b), shipped: shipped.sort((a, b) => a - b), waiting, repairs, spentUsd };
}

/** Start of the current shift: 08:00 local today, or 20:00 yesterday before that. */
export function shiftStart(now: number): number {
  const d = new Date(now);
  const at8 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 8).getTime();
  const at20 = new Date(d.getFullYear(), d.getMonth(), d.getDate(), 20).getTime();
  if (now >= at20) return at20;
  if (now >= at8) return at8;
  return at20 - 24 * 3600 * 1000;
}

/** Jobs to show on the floor's counters and in Operations (not forked-away parents). */
export function jobsOnFloor(floor: FloorState): JobSummary[] {
  return Object.values(floor.crates)
    .filter((c) => c.status !== "forked")
    .map((c) => c.job);
}

/** A key press, without the DOM event, so the shortcut logic stays testable. */
export interface KeyPress {
  key: string;
  meta?: boolean;
  ctrl?: boolean;
  alt?: boolean;
  /** KeyboardEvent field names work too, so a raw event can be passed in. */
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

export interface DrawerState {
  drawerOpen: boolean;
  /** A job or station side panel is open. */
  panelOpen: boolean;
  /** The focus is in a text field, so single-letter shortcuts stay out of the way. */
  typing: boolean;
}

export type DrawerAction = "toggle" | "open" | "close-panel" | "close-drawer" | "ack" | "none";

/**
 * Global shortcuts. ⌘1 / Ctrl-1 toggle the Operations drawer and ⌘K acknowledges P1 alarms
 * (desktop shell); browsers keep ⌘1 for tab switching, so plain O and A work too.
 * Esc closes the side panel first, then the drawer.
 */
export function drawerKey(k: KeyPress, s: DrawerState): DrawerAction {
  const mod = !!(k.meta || k.ctrl || k.metaKey || k.ctrlKey);
  const plain = !mod && !(k.alt || k.altKey) && !s.typing;
  if (mod && k.key === "1") return "toggle";
  if (mod && (k.key === "k" || k.key === "K")) return "ack";
  if (plain && k.key === "o") return s.drawerOpen ? "none" : "open";
  if (plain && k.key === "a") return "ack";
  if (k.key === "Escape") return s.panelOpen ? "close-panel" : s.drawerOpen ? "close-drawer" : "none";
  return "none";
}

export type NavAction =
  | { kind: "none" }
  | { kind: "select"; index: number }
  | { kind: "expand"; expanded: string | null }
  | { kind: "open"; jobId: string };

/** Operations board keys: j/k and arrows move inside the list, Enter expands in place, o opens the ticket. */
export function opsNav(key: string, rows: ReadonlyArray<{ id: string }>, selected: number, expanded: string | null): NavAction {
  if (rows.length === 0) return { kind: "none" };
  const at = Math.min(rows.length - 1, Math.max(0, selected));
  const current = rows[at]!;
  if (key === "j" || key === "ArrowDown") return { kind: "select", index: Math.min(rows.length - 1, at + 1) };
  if (key === "k" || key === "ArrowUp") return { kind: "select", index: Math.max(0, at - 1) };
  if (key === "Enter") return { kind: "expand", expanded: expanded === current.id ? null : current.id };
  if (key === "o") return { kind: "open", jobId: current.id };
  return { kind: "none" };
}

export interface AlarmTile {
  key: string;
  jobId: string;
  ticket: number;
  priority: "p1" | "p2";
  label: string;
  age: string;
  acknowledged: boolean;
  /** Unacknowledged P1 tiles flash at 1 Hz; P2 tiles never flash. */
  flashing: boolean;
  firstOut: boolean;
}

/** Alarm tiles for the floor: one per job in P1 or P2, highest priority then oldest first. */
export function alarmTiles(jobs: JobSummary[], acked: ReadonlySet<string>, now: number): AlarmTile[] {
  const alarms = alarmsOf(jobs);
  const first = firstOut(alarms, acked);
  return alarms.map((a) => {
    const acknowledged = acked.has(a.key);
    return {
      key: a.key,
      jobId: a.jobId,
      ticket: a.ticket,
      priority: a.priority,
      label: a.label,
      age: age(a.since, now),
      acknowledged,
      flashing: a.priority === "p1" && !acknowledged,
      firstOut: a.key === first,
    };
  });
}

export interface MenuItem {
  action: "cancel" | "replay";
  label: string;
  /** Question the operator must confirm before the dashboard calls the API. */
  confirm: string;
  disabled: boolean;
}

/** Items of the job panel's ⋯ menu. Every item needs confirmation. */
export function jobMenu(job: JobSummary, from: string): MenuItem[] {
  return [
    {
      action: "replay",
      label: `Replay from ${from}…`,
      confirm: `Replay job #${job.ticket_number} from ${from}? The work after that station runs again.`,
      disabled: false,
    },
    {
      action: "cancel",
      label: "Cancel job…",
      confirm: `Cancel job #${job.ticket_number}? It moves to abandoned.`,
      disabled: TERMINAL.includes(job.state),
    },
  ];
}
