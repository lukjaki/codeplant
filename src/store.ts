import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";

/**
 * Job states. Waiting states hold no process: a job waiting on a human is just a row.
 * Terminal states: done, abandoned.
 */
export const JOB_STATES = [
  "grilling",
  "awaiting_reply",
  "awaiting_approval",
  "planning",
  "awaiting_plan_approval",
  "implementing",
  "verifying",
  "shipping",
  "escalated",
  "done",
  "abandoned",
] as const;
export type JobState = (typeof JOB_STATES)[number];
export const TERMINAL_STATES: readonly JobState[] = ["done", "abandoned"];

export interface Job {
  id: string;
  project_id: string;
  ticket_number: number;
  state: JobState;
  branch: string | null;
  worktree: string | null;
  base_sha: string | null;
  /** Number of grilling rounds posted so far. */
  round: number;
  /** sha256 of the spec posted for approval; approval is bound to it. */
  spec_hash: string | null;
  approved_spec_hash: string | null;
  /** Highest ticket comment id already processed. */
  last_comment_id: number;
  /** Invalid-output retries of the current station. */
  station_attempt: number;
  /** Implement → Verify repair cycles used. */
  repair_attempts: number;
  /** Number of Implement runs so far (for commit messages and archives). */
  implement_runs: number;
  last_failure_signature: string | null;
  /** Guidance for the next station run: validation errors, /revise or /retry notes. */
  note: string | null;
  /** State to return to on /retry after an escalation. */
  resume_state: JobState | null;
  escalation_reason: string | null;
  /** Commands only count if posted after this comment (the spec, plan or escalation they answer). */
  gate_comment_id: number | null;
  cr_url: string | null;
  created_at: string;
  updated_at: string;
}

export interface JobEvent {
  seq: number;
  job_id: string;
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

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ticket_number INTEGER NOT NULL,
  state TEXT NOT NULL,
  branch TEXT,
  worktree TEXT,
  base_sha TEXT,
  round INTEGER NOT NULL DEFAULT 0,
  spec_hash TEXT,
  approved_spec_hash TEXT,
  last_comment_id INTEGER NOT NULL DEFAULT 0,
  station_attempt INTEGER NOT NULL DEFAULT 0,
  repair_attempts INTEGER NOT NULL DEFAULT 0,
  implement_runs INTEGER NOT NULL DEFAULT 0,
  last_failure_signature TEXT,
  note TEXT,
  resume_state TEXT,
  escalation_reason TEXT,
  gate_comment_id INTEGER,
  cr_url TEXT,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  UNIQUE (project_id, ticket_number)
);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_job ON events (job_id, seq);
CREATE TABLE IF NOT EXISTS baseline_change_requests (
  project_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  merged_at TEXT NOT NULL,
  head_ref TEXT NOT NULL,
  is_factory INTEGER NOT NULL,
  is_revert INTEGER NOT NULL,
  reverts_number INTEGER,
  PRIMARY KEY (project_id, number)
);
`;

type Row = Record<string, unknown>;

export class Store {
  private db: DatabaseSync;

  constructor(path: string, private now: () => Date = () => new Date()) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  close(): void {
    this.db.close();
  }

  createJob(projectId: string, ticketNumber: number): Job {
    const ts = this.now().toISOString();
    const id = `${projectId}-${ticketNumber}`;
    this.db
      .prepare(
        `INSERT INTO jobs (id, project_id, ticket_number, state, created_at, updated_at) VALUES (?, ?, ?, 'grilling', ?, ?)`,
      )
      .run(id, projectId, ticketNumber, ts, ts);
    return this.getJob(id)!;
  }

  getJob(id: string): Job | undefined {
    const row = this.db.prepare(`SELECT * FROM jobs WHERE id = ?`).get(id) as Row | undefined;
    return row ? ({ ...row } as unknown as Job) : undefined;
  }

  findJobByTicket(projectId: string, ticketNumber: number): Job | undefined {
    const row = this.db
      .prepare(`SELECT * FROM jobs WHERE project_id = ? AND ticket_number = ?`)
      .get(projectId, ticketNumber) as Row | undefined;
    return row ? ({ ...row } as unknown as Job) : undefined;
  }

  listJobs(opts: { projectId?: string; activeOnly?: boolean } = {}): Job[] {
    const where: string[] = [];
    const params: string[] = [];
    if (opts.projectId) {
      where.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts.activeOnly) where.push(`state NOT IN (${TERMINAL_STATES.map((s) => `'${s}'`).join(",")})`);
    const sql = `SELECT * FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at`;
    return (this.db.prepare(sql).all(...params) as Row[]).map((r) => ({ ...r }) as unknown as Job);
  }

  updateJob(id: string, patch: Partial<Omit<Job, "id" | "project_id" | "ticket_number" | "created_at">>): Job {
    const keys = Object.keys(patch).filter((k) => (patch as Row)[k] !== undefined);
    if (keys.length) {
      const sets = keys.map((k) => `${k} = ?`).join(", ");
      const values = keys.map((k) => (patch as Record<string, string | number | null>)[k]!);
      this.db
        .prepare(`UPDATE jobs SET ${sets}, updated_at = ? WHERE id = ?`)
        .run(...values, this.now().toISOString(), id);
    }
    return this.getJob(id)!;
  }

  appendEvent(jobId: string, type: string, data: Record<string, unknown> = {}): void {
    this.db
      .prepare(`INSERT INTO events (job_id, ts, type, data) VALUES (?, ?, ?, ?)`)
      .run(jobId, this.now().toISOString(), type, JSON.stringify(data));
  }

  listEvents(jobId: string): JobEvent[] {
    return (this.db.prepare(`SELECT * FROM events WHERE job_id = ? ORDER BY seq`).all(jobId) as Row[]).map((r) => ({
      seq: Number(r.seq),
      job_id: String(r.job_id),
      ts: String(r.ts),
      type: String(r.type),
      data: JSON.parse(String(r.data)) as Record<string, unknown>,
    }));
  }

  upsertBaseline(cr: BaselineChangeRequest): void {
    this.db
      .prepare(
        `INSERT INTO baseline_change_requests (project_id, number, title, author, merged_at, head_ref, is_factory, is_revert, reverts_number)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT (project_id, number) DO UPDATE SET title = excluded.title, author = excluded.author,
           merged_at = excluded.merged_at, head_ref = excluded.head_ref, is_factory = excluded.is_factory,
           is_revert = excluded.is_revert, reverts_number = excluded.reverts_number`,
      )
      .run(
        cr.project_id,
        cr.number,
        cr.title,
        cr.author,
        cr.merged_at,
        cr.head_ref,
        cr.is_factory ? 1 : 0,
        cr.is_revert ? 1 : 0,
        cr.reverts_number,
      );
  }

  listBaseline(projectId: string): BaselineChangeRequest[] {
    return (
      this.db
        .prepare(`SELECT * FROM baseline_change_requests WHERE project_id = ? ORDER BY merged_at`)
        .all(projectId) as Row[]
    ).map((r) => ({
      project_id: String(r.project_id),
      number: Number(r.number),
      title: String(r.title),
      author: String(r.author),
      merged_at: String(r.merged_at),
      head_ref: String(r.head_ref),
      is_factory: Number(r.is_factory) === 1,
      is_revert: Number(r.is_revert) === 1,
      reverts_number: r.reverts_number === null ? null : Number(r.reverts_number),
    }));
  }
}
