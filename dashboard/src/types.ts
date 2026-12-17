/** Wire types for the codeplant server API (docs/api.md). Keep in sync with that document. */

export const JOB_STATES = [
  "grilling",
  "awaiting_reply",
  "awaiting_approval",
  "reproducing",
  "awaiting_repro_confirmation",
  "planning",
  "awaiting_plan_approval",
  "awaiting_release",
  "implementing",
  "verifying",
  "reviewing",
  "shipping",
  "in_review",
  "queued_for_merge",
  "escalated",
  "done",
  "merged",
  "abandoned",
  "declined",
] as const;
export type JobState = (typeof JOB_STATES)[number];

/** Machines on the floor, in line order. */
export const STATIONS = ["intake", "grill", "reproduce", "plan", "implement", "verify", "review", "ship", "merge_queue"] as const;
export type Station = (typeof STATIONS)[number];

export type Role = "viewer" | "operator" | "admin";

export interface Me {
  login: string;
  role: Role;
  operatorOf: string[];
}

export interface Project {
  id: string;
  repo: string;
  forge: "github" | "gitlab";
}

export interface JobSummary {
  id: string;
  project_id: string;
  ticket_number: number;
  state: JobState;
  work_type: "feature" | "bug" | null;
  parent_job_id: string | null;
  repair_attempts: number;
  cost_usd: number;
  cr_url: string | null;
  escalation_reason: string | null;
  created_at: string;
  updated_at: string;
  /** Flag `ticket_priority`: the priority from the ticket label, and the priority after aging. */
  priority?: TicketPriority;
  effective_priority?: TicketPriority;
}

/** A ticket priority from the `codeplant:p0`..`codeplant:p3` labels. Not the alarm `Priority` in ops.ts. */
export type TicketPriority = "p0" | "p1" | "p2" | "p3";

/** `Job` is JobSummary plus more fields; the dashboard only reads the summary part. */
export type Job = JobSummary & Record<string, unknown>;

export interface JobEvent {
  seq: number;
  job_id: string;
  project_id: string;
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

export interface RunSummary {
  run: string;
  station: string;
  files: string[];
}

export interface JobDetail {
  job: Job;
  events: JobEvent[];
  runs: RunSummary[];
}

export interface StationStats {
  station: Station;
  queued: number;
  active: number;
  avgDurationMs: number;
  retryRate: number;
  costUsd: number;
}

export interface LedgerGroup {
  group: "human" | "factory";
  merged: number;
  reverted: number;
  defects: number;
  revertRate: number;
  defectRate: number;
}

export interface Ledger {
  project_id: string;
  groups: LedgerGroup[];
  causes: { cause: string; count: number }[];
  leading: { acceptancePassRate: number | null; avgReviewRounds: number | null };
}

/** Payload of an SSE `job_event` message. */
export interface StreamMessage {
  event: JobEvent;
  job: JobSummary;
}

export const REPLAY_FROM = ["plan", "implement", "verify", "review"] as const;
export type ReplayFrom = (typeof REPLAY_FROM)[number];

/** GET /api/status: does a long-running process need a restart to run new code? */
export interface Fingerprint {
  version: string;
  hash: string;
}
export interface ProcessStatus {
  restart_needed: boolean;
  start: Fingerprint | null;
  current: Fingerprint | null;
}
export interface Status {
  server: ProcessStatus;
  run: (ProcessStatus & { updated_at: string }) | null;
}

/** GET /api/status with the `factory_activity` flag on: the factory line and the activity of each job. */
export interface FactoryStatus {
  running: boolean;
  last_tick_at: string | null;
  pid: number | null;
  host: string | null;
  poll_interval_seconds: number | null;
}
export type Activity = "working" | "queued" | "factory_not_running";
export type QueuedReason = "global_limit" | "project_limit" | "budget" | "review_queue" | "dependency";
export interface ActivityJob {
  id: string;
  activity?: Activity;
  queued_reason?: QueuedReason | null;
  /** Readable text: the queued reason, or null for working and factory_not_running. */
  reason?: string | null;
  working_seconds?: number;
  /** The job's station; the next four are set only for a job with run activity. */
  station?: string;
  station_seconds?: number;
  last_activity_seconds?: number;
  last_action?: string;
  label?: ActivityLabel;
}
/** How long the running station has been silent. */
export type ActivityLabel = "active" | "quiet" | "stalled";
export interface ActivityProject {
  project_id: string;
  in_progress: ActivityJob[];
}
export interface ActivityStatus {
  factory: FactoryStatus;
  projects: ActivityProject[];
}

/** Production plan (flag `production_plan`): GET /api/projects/<id>/plan. */
export interface ProductionPlan {
  project_id: string;
  order: string[];
  pins: Record<string, string>;
  window: { start: string; end: string } | null;
  override: { start: string; end: string } | null;
  moved?: string[];
  updated_at: string | null;
}

export interface PlanWindowState {
  open: boolean;
  today: { start: string; end: string } | null;
  opensAt: string | null;
}

export interface PlanResponse {
  plan: ProductionPlan;
  timezone: string | null;
  window_state: PlanWindowState;
}

/** One bar of the plan chart: the estimate runs from `end_low` to `end_high`. */
export interface PlanBar {
  job_id: string;
  state: JobState;
  start: string;
  end_low: string;
  end_high: string;
  moved: boolean;
  /** plan, implement, verify, review or human (waiting for a human). */
  stage?: "plan" | "implement" | "verify" | "review" | "human";
  ticket_number?: number | null;
  /** The job a split part was split from. */
  parent_job_id?: string | null;
  /** The split parts this job depends on. */
  depends_on?: string[];
}

/** GET /api/projects/<id>/plan/layout. */
export interface PlanLayout {
  bars: PlanBar[];
  windows: { start: string; end: string }[];
  window_state: PlanWindowState;
  timezone: string | null;
  now: string;
  concurrency: { project_in_use: number; project_limit: number; global_in_use: number; global_limit: number };
}

/** The answer of a plan-changing POST (flag `production_plan`). */
export interface PlanChangeResponse {
  plan: ProductionPlan;
  window_state: PlanWindowState;
}

/** POST /plan/order: the new plan, or a 409 refusal with the connected items to move together. */
/** An open issue without the trigger label, from GET plan/backlog (flag `production_plan`). */
export interface BacklogIssue {
  number: number;
  title: string;
  url: string;
}

export type PlanOrderResult = ({ ok: true } & PlanChangeResponse) | { ok: false; error: string; connected: string[] };
