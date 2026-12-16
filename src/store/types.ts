import { isOn } from "../flags.js";

/**
 * Persistence contract shared by the SQLite store (local mode) and the Postgres store
 * (serve mode). Jobs are stored as JSON documents plus a few indexed columns, so new job
 * fields never need a migration. Events are append-only (ADR-0008).
 */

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

/** Jobs in these states never run again. `done` is kept for M0 data. */
export const TERMINAL_STATES: readonly JobState[] = ["done", "merged", "abandoned", "declined"];

/** Waiting states hold no container and no process: a job waiting on a human is just a row. */
export const WAITING_STATES: readonly JobState[] = [
  "awaiting_reply",
  "awaiting_approval",
  "awaiting_repro_confirmation",
  "awaiting_plan_approval",
  "awaiting_release",
  "in_review",
  "queued_for_merge",
  "escalated",
];

export interface Job {
  id: string;
  project_id: string;
  ticket_number: number;
  state: JobState;
  work_type: "feature" | "bug" | null;
  /** For split change requests: the job this one was split from, and its sibling dependencies. */
  parent_job_id: string | null;
  depends_on: string[];
  /** Acceptance criteria this job covers (all of the spec unless split). */
  ac_ids: string[] | null;
  /**
   * Feature flag a split feature ships behind: set on the parent and every child. With `flag_removal`,
   * this job removes the flag once every child has merged and an approver comments `/release`.
   */
  feature_flag?: string | null;
  flag_removal?: boolean;
  branch: string | null;
  worktree: string | null;
  base_sha: string | null;
  round: number;
  spec_hash: string | null;
  approved_spec_hash: string | null;
  last_comment_id: number;
  /** Grill reads only ticket comments with a higher id (set on a restart, so old rounds stay out). */
  comment_floor: number;
  last_cr_comment_id: number;
  station_attempt: number;
  repair_attempts: number;
  implement_runs: number;
  last_failure_signature: string | null;
  note: string | null;
  resume_state: JobState | null;
  escalation_reason: string | null;
  gate_comment_id: number | null;
  cr_number: number | null;
  cr_url: string | null;
  /** Head commit that passed Verify and Review; a different head invalidates the evidence (hash binding). */
  verified_head_sha: string | null;
  /** Spend so far across all agent runs (USD). */
  cost_usd: number;
  /** Merge queue: the base+heads combination last checked (avoids re-verifying an unchanged batch). */
  merge_checked: string | null;
  /** When the cleanup removed the job's worktree, scratch directory and branch. */
  cleaned_at?: string | null;
  /** Why the scheduler skipped this runnable job on its last tick; null when it is not held. */
  queued_reason?: QueuedReason | null;
  /** Usage-limit hold: no station run with the same driver starts before this time (ISO); null when not held. */
  usage_limit_until: string | null;
  /** Total time this job was held for usage limits (ms). Past 24 hours, a new limit escalates. */
  usage_limit_held_ms: number;
  /** The forge ticket a split part owns (its sub-issue); null or absent: it uses `ticket_number`. */
  sub_issue?: number | null;
  /** The latest agent activity of the running station (flag `factory_activity`); null before the first run. */
  activity?: JobActivity | null;
  created_at: string;
  updated_at: string;
}

/** Live activity of a station run. codeplant writes it at most once every 15 seconds and at the end of the run. */
export interface JobActivity {
  /** Time of the latest activity (ISO). */
  at: string;
  /** Short description of the latest action, for example "editing src/verify.ts" or "running". */
  action: string;
  /** Count of agent output messages in this station run. */
  message_count: number;
  station_started_at: string;
  /** Id of the running Verify check, for example "basics.test"; null outside Verify. */
  verify_check: string | null;
}

/** Reasons the scheduler holds a runnable job, in the order it checks them. */
export type QueuedReason = "dependency" | "global_limit" | "project_limit" | "budget" | "review_queue" | "usage_limit";

export type JobPatch = Partial<Omit<Job, "id" | "project_id" | "ticket_number" | "created_at" | "updated_at">>;

export interface JobEvent {
  seq: number;
  job_id: string;
  project_id: string;
  ts: string;
  type: string;
  data: Record<string, unknown>;
}

export interface BaselineChangeRequest {
  project_id: string;
  number: number;
  title: string;
  author: string;
  merged_at: string;
  head_ref: string;
  is_factory: boolean;
  is_revert: boolean;
  reverts_number: number | null;
}

export const CAUSE_CLASSES = ["spec-wrong", "spec-missed-case", "plan-wrong", "implementation-bug", "test-gap", "environment"] as const;
export type CauseClass = (typeof CAUSE_CLASSES)[number];

/** A defect or revert attributed to the change request that introduced it (quality ledger). */
export interface Attribution {
  project_id: string;
  /** Bug ticket or revert change request that revealed the defect. */
  source: string;
  kind: "defect" | "revert";
  change_request: number;
  introducing_sha: string | null;
  is_factory: boolean;
  cause: CauseClass | null;
  status: "proposed" | "confirmed" | "rejected";
  confirmed_by: string | null;
  /** Ticket comment proposing the attribution; `/attribute` replies after it settle it. */
  proposal_comment_id?: number | null;
  ticket?: number | null;
  created_at: string;
}

export interface HeartbeatJob {
  job_id: string;
  station: string;
  started_at: string;
}

/** The liveness record of one factory process, keyed by (host, pid). */
export interface Heartbeat {
  host: string;
  pid: number;
  /** When this record was last written. Readers compare it with 3 × poll_interval_seconds. */
  written_at: string;
  last_tick_at: string | null;
  poll_interval_seconds: number;
  jobs: HeartbeatJob[];
}

export interface JobStore {
  createJob(projectId: string, ticketNumber: number, init?: JobPatch & { id?: string }): Promise<Job>;
  getJob(id: string): Promise<Job | undefined>;
  findJobByTicket(projectId: string, ticketNumber: number): Promise<Job | undefined>;
  listJobs(opts?: { projectId?: string; activeOnly?: boolean; states?: JobState[] }): Promise<Job[]>;
  updateJob(id: string, patch: JobPatch): Promise<Job>;

  appendEvent(jobId: string, type: string, data?: Record<string, unknown>): Promise<JobEvent>;
  listEvents(jobId: string): Promise<JobEvent[]>;
  /** Global event feed for the dashboard and replay. */
  listAllEvents(opts?: { afterSeq?: number; limit?: number; projectIds?: string[] }): Promise<JobEvent[]>;

  upsertBaseline(cr: BaselineChangeRequest): Promise<void>;
  listBaseline(projectId: string): Promise<BaselineChangeRequest[]>;

  upsertAttribution(a: Attribution): Promise<void>;
  listAttributions(projectId: string): Promise<Attribution[]>;

  /** Insert the heartbeat, or replace the one with the same (host, pid). No-op while `factory_activity` is off. */
  writeHeartbeat(hb: Heartbeat): Promise<void>;
  /** Every heartbeat, ordered by host and pid. Empty while `factory_activity` is off. */
  listHeartbeats(): Promise<Heartbeat[]>;

  close(): Promise<void>;
}

export function newJob(projectId: string, ticketNumber: number, now: string, init: JobPatch & { id?: string } = {}): Job {
  const { id, ...rest } = init;
  const activity = isOn("factory_activity") ? { queued_reason: null, activity: null } : {};
  const subIssue = isOn("sub_issues") ? { sub_issue: null } : {};
  return {
    id: id ?? `${projectId}-${ticketNumber}`,
    project_id: projectId,
    ticket_number: ticketNumber,
    state: "grilling",
    work_type: null,
    parent_job_id: null,
    depends_on: [],
    ac_ids: null,
    feature_flag: null,
    flag_removal: false,
    branch: null,
    worktree: null,
    base_sha: null,
    round: 0,
    spec_hash: null,
    approved_spec_hash: null,
    last_comment_id: 0,
    comment_floor: 0,
    last_cr_comment_id: 0,
    station_attempt: 0,
    repair_attempts: 0,
    implement_runs: 0,
    last_failure_signature: null,
    note: null,
    resume_state: null,
    escalation_reason: null,
    gate_comment_id: null,
    cr_number: null,
    cr_url: null,
    verified_head_sha: null,
    cost_usd: 0,
    merge_checked: null,
    cleaned_at: null,
    usage_limit_until: null,
    usage_limit_held_ms: 0,
    created_at: now,
    updated_at: now,
    ...activity,
    ...subIssue,
    ...rest,
  };
}
