import pg from "pg";
import type { Notification, Pool as PgPool, PoolClient } from "pg";
import { isOn } from "../flags.js";
import {
  TERMINAL_STATES,
  newJob,
  type Attribution,
  type BaselineChangeRequest,
  type Heartbeat,
  type Job,
  type JobEvent,
  type JobPatch,
  type JobState,
  type JobStore,
  emptyPlan,
  type ProductionPlan,
  planToSave,
} from "./types.js";

/** Channel on which `appendEvent` announces new event sequence numbers. */
export const EVENTS_CHANNEL = "codeplant_events";

const DEFAULT_EVENT_LIMIT = 500;
const MAX_EVENT_LIMIT = 5000;
/** Arbitrary constant key for the advisory lock that serialises schema creation across instances. */
const SCHEMA_LOCK_KEY = 0x636f6465; // "code"

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ticket_number INTEGER NOT NULL,
  state TEXT NOT NULL,
  doc JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_project_state ON jobs (project_id, state);
CREATE INDEX IF NOT EXISTS jobs_project_ticket ON jobs (project_id, ticket_number);
CREATE TABLE IF NOT EXISTS events (
  seq BIGSERIAL PRIMARY KEY,
  job_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  ts TIMESTAMPTZ NOT NULL,
  type TEXT NOT NULL,
  data JSONB NOT NULL
);
CREATE INDEX IF NOT EXISTS events_job ON events (job_id, seq);
CREATE INDEX IF NOT EXISTS events_project ON events (project_id, seq);
CREATE TABLE IF NOT EXISTS baseline_change_requests (
  project_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  title TEXT NOT NULL,
  author TEXT NOT NULL,
  merged_at TEXT NOT NULL,
  head_ref TEXT NOT NULL,
  is_factory BOOLEAN NOT NULL,
  is_revert BOOLEAN NOT NULL,
  reverts_number INTEGER,
  PRIMARY KEY (project_id, number)
);
CREATE TABLE IF NOT EXISTS attributions (
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  change_request INTEGER NOT NULL,
  kind TEXT NOT NULL,
  doc JSONB NOT NULL,
  PRIMARY KEY (project_id, source)
);
`;

/** Created on the first heartbeat call while `factory_activity` is on, so a flag-off store stays as before. */
/** Created on first use (flag `production_plan`), so a flag-off store stays as before. */
const PLANS_SCHEMA = `CREATE TABLE IF NOT EXISTS plans (project_id TEXT PRIMARY KEY, doc JSONB NOT NULL);`;

const HEARTBEATS_SCHEMA = `
CREATE TABLE IF NOT EXISTS heartbeats (
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  doc JSONB NOT NULL,
  PRIMARY KEY (host, pid)
);
`;

type Row = Record<string, unknown>;

function toIso(v: unknown): string {
  return v instanceof Date ? v.toISOString() : String(v);
}

function rowToEvent(r: Row): JobEvent {
  return {
    seq: Number(r.seq),
    job_id: String(r.job_id),
    project_id: String(r.project_id),
    ts: toIso(r.ts),
    type: String(r.type),
    data: (r.data ?? {}) as Record<string, unknown>,
  };
}

/**
 * Postgres-backed JobStore for serve mode. Jobs are JSON documents (`doc`) with a few
 * indexed columns kept in sync (state, timestamps), so new job fields need no migration.
 */
export class PostgresStore implements JobStore {
  private heartbeatsReady: Promise<void> | null = null;
  private plansReady: Promise<void> | null = null;

  private constructor(
    private readonly pool: PgPool,
    private readonly now: () => Date,
  ) {}

  /** Connect and create the schema if missing. */
  static async connect(url: string, opts: { now?: () => Date; max?: number } = {}): Promise<PostgresStore> {
    const pool = new pg.Pool({ connectionString: url, max: opts.max ?? 10 });
    // Idle clients can error when the server goes away; without a listener that crashes the process.
    pool.on("error", () => {});
    try {
      const client = await pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK_KEY]);
        await client.query(SCHEMA);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    } catch (err) {
      await pool.end().catch(() => {});
      throw err;
    }
    return new PostgresStore(pool, opts.now ?? (() => new Date()));
  }

  async close(): Promise<void> {
    await this.pool.end();
  }

  async createJob(projectId: string, ticketNumber: number, init: JobPatch & { id?: string } = {}): Promise<Job> {
    const ts = this.now().toISOString();
    const job = newJob(projectId, ticketNumber, ts, init);
    await this.pool.query(
      `INSERT INTO jobs (id, project_id, ticket_number, state, doc, created_at, updated_at)
       VALUES ($1, $2, $3, $4, $5::jsonb, $6, $6)`,
      [job.id, job.project_id, job.ticket_number, job.state, JSON.stringify(job), ts],
    );
    return job;
  }

  async getJob(id: string): Promise<Job | undefined> {
    const r = await this.pool.query(`SELECT doc FROM jobs WHERE id = $1`, [id]);
    return r.rows[0] ? (r.rows[0].doc as Job) : undefined;
  }

  async findJobByTicket(projectId: string, ticketNumber: number): Promise<Job | undefined> {
    const r = await this.pool.query(
      `SELECT doc FROM jobs
       WHERE project_id = $1 AND ticket_number = $2 AND (doc->>'parent_job_id') IS NULL
       ORDER BY created_at, id LIMIT 1`,
      [projectId, ticketNumber],
    );
    return r.rows[0] ? (r.rows[0].doc as Job) : undefined;
  }

  async listJobs(opts: { projectId?: string; activeOnly?: boolean; states?: JobState[] } = {}): Promise<Job[]> {
    const where: string[] = [];
    const params: unknown[] = [];
    if (opts.projectId !== undefined) {
      params.push(opts.projectId);
      where.push(`project_id = $${params.length}`);
    }
    if (opts.activeOnly) {
      params.push([...TERMINAL_STATES]);
      where.push(`NOT (state = ANY($${params.length}::text[]))`);
    }
    if (opts.states) {
      params.push(opts.states);
      where.push(`state = ANY($${params.length}::text[])`);
    }
    const sql = `SELECT doc FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`;
    const r = await this.pool.query(sql, params);
    return r.rows.map((row: Row) => row.doc as Job);
  }

  async updateJob(id: string, patch: JobPatch): Promise<Job> {
    const ts = this.now().toISOString();
    // Immutable identity fields are never patched, even if a caller smuggles them in.
    const clean: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(patch)) {
      if (v === undefined || ["id", "project_id", "ticket_number", "created_at", "updated_at"].includes(k)) continue;
      clean[k] = v;
    }
    clean.updated_at = ts;
    // A single UPDATE is atomic: concurrent patches to different fields both survive.
    const r = await this.pool.query(
      `UPDATE jobs
       SET doc = doc || $2::jsonb,
           state = COALESCE($2::jsonb->>'state', state),
           updated_at = $3
       WHERE id = $1
       RETURNING doc`,
      [id, JSON.stringify(clean), ts],
    );
    if (!r.rows[0]) throw new Error(`job ${id} not found`);
    return r.rows[0].doc as Job;
  }

  async appendEvent(jobId: string, type: string, data: Record<string, unknown> = {}): Promise<JobEvent> {
    const ts = this.now().toISOString();
    // Insert and announce in one statement; NOTIFY is delivered on commit, so listeners never see
    // a sequence number before its row is visible.
    const r = await this.pool.query(
      `WITH ins AS (
         INSERT INTO events (job_id, project_id, ts, type, data)
         VALUES ($1, COALESCE((SELECT project_id FROM jobs WHERE id = $1), ''), $2, $3, $4::jsonb)
         RETURNING seq, job_id, project_id, ts, type, data
       )
       SELECT ins.*, pg_notify('${EVENTS_CHANNEL}', ins.seq::text) FROM ins`,
      [jobId, ts, type, JSON.stringify(data)],
    );
    return rowToEvent(r.rows[0] as Row);
  }

  async listEvents(jobId: string): Promise<JobEvent[]> {
    const r = await this.pool.query(
      `SELECT seq, job_id, project_id, ts, type, data FROM events WHERE job_id = $1 ORDER BY seq`,
      [jobId],
    );
    return r.rows.map(rowToEvent);
  }

  /**
   * Global feed ordered by seq. `projectIds`, when given, restricts the feed to those projects
   * (an empty list yields no events).
   */
  async listAllEvents(opts: { afterSeq?: number; limit?: number; projectIds?: string[] } = {}): Promise<JobEvent[]> {
    const limit = Math.min(Math.max(1, Math.floor(opts.limit ?? DEFAULT_EVENT_LIMIT)), MAX_EVENT_LIMIT);
    const params: unknown[] = [opts.afterSeq ?? 0, limit];
    let filter = "";
    if (opts.projectIds) {
      params.push(opts.projectIds);
      filter = `AND project_id = ANY($3::text[])`;
    }
    const r = await this.pool.query(
      `SELECT seq, job_id, project_id, ts, type, data FROM events
       WHERE seq > $1 ${filter} ORDER BY seq LIMIT $2`,
      params,
    );
    return r.rows.map(rowToEvent);
  }

  /**
   * Subscribe to new-event notifications (one dedicated connection). `onSeq` receives each new
   * event's seq; read the rows with `listAllEvents({ afterSeq })`. Returns an unsubscribe function.
   */
  async listen(onSeq: (seq: number) => void): Promise<() => Promise<void>> {
    const client: PoolClient = await this.pool.connect();
    const handler = (msg: Notification) => {
      if (msg.channel !== EVENTS_CHANNEL || !msg.payload) return;
      const seq = Number(msg.payload);
      if (Number.isFinite(seq)) onSeq(seq);
    };
    client.on("notification", handler);
    await client.query(`LISTEN ${EVENTS_CHANNEL}`);
    let closed = false;
    return async () => {
      if (closed) return;
      closed = true;
      client.off("notification", handler);
      try {
        await client.query(`UNLISTEN ${EVENTS_CHANNEL}`);
        client.release();
      } catch (err) {
        client.release(err instanceof Error ? err : true);
      }
    };
  }

  async upsertBaseline(cr: BaselineChangeRequest): Promise<void> {
    await this.pool.query(
      `INSERT INTO baseline_change_requests
         (project_id, number, title, author, merged_at, head_ref, is_factory, is_revert, reverts_number)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)
       ON CONFLICT (project_id, number) DO UPDATE SET title = excluded.title, author = excluded.author,
         merged_at = excluded.merged_at, head_ref = excluded.head_ref, is_factory = excluded.is_factory,
         is_revert = excluded.is_revert, reverts_number = excluded.reverts_number`,
      [cr.project_id, cr.number, cr.title, cr.author, cr.merged_at, cr.head_ref, cr.is_factory, cr.is_revert, cr.reverts_number],
    );
  }

  async listBaseline(projectId: string): Promise<BaselineChangeRequest[]> {
    const r = await this.pool.query(
      `SELECT * FROM baseline_change_requests WHERE project_id = $1 ORDER BY merged_at, number`,
      [projectId],
    );
    return r.rows.map((row: Row) => ({
      project_id: String(row.project_id),
      number: Number(row.number),
      title: String(row.title),
      author: String(row.author),
      merged_at: String(row.merged_at),
      head_ref: String(row.head_ref),
      is_factory: Boolean(row.is_factory),
      is_revert: Boolean(row.is_revert),
      reverts_number: row.reverts_number === null ? null : Number(row.reverts_number),
    }));
  }

  /** One attribution per (project, source); the whole record (incl. optional fields) lives in `doc`. */
  async upsertAttribution(a: Attribution): Promise<void> {
    await this.pool.query(
      `INSERT INTO attributions (project_id, source, change_request, kind, doc)
       VALUES ($1, $2, $3, $4, $5::jsonb)
       ON CONFLICT (project_id, source) DO UPDATE SET change_request = excluded.change_request, kind = excluded.kind, doc = excluded.doc`,
      [a.project_id, a.source, a.change_request, a.kind, JSON.stringify(a)],
    );
  }

  async listAttributions(projectId: string): Promise<Attribution[]> {
    const r = await this.pool.query(
      `SELECT doc FROM attributions WHERE project_id = $1 ORDER BY doc->>'created_at', source`,
      [projectId],
    );
    return r.rows.map((row: Row) => row.doc as Attribution);
  }

  /** Create the heartbeats table once per instance, under the same advisory lock as `connect()`. */
  private ensureHeartbeats(): Promise<void> {
    this.heartbeatsReady ??= this.createUnderLock(HEARTBEATS_SCHEMA).catch((err: unknown) => {
      this.heartbeatsReady = null;
      throw err;
    });
    return this.heartbeatsReady;
  }

  /** Create the plans table once per instance (flag `production_plan`). */
  private ensurePlans(): Promise<void> {
    this.plansReady ??= this.createUnderLock(PLANS_SCHEMA).catch((err: unknown) => {
      this.plansReady = null;
      throw err;
    });
    return this.plansReady;
  }

  async getPlan(projectId: string): Promise<ProductionPlan> {
    await this.ensurePlans();
    const r = await this.pool.query(`SELECT doc FROM plans WHERE project_id = $1`, [projectId]);
    const row = r.rows[0] as Row | undefined;
    return row ? { ...emptyPlan(projectId), ...(row.doc as ProductionPlan) } : emptyPlan(projectId);
  }

  async savePlan(plan: ProductionPlan): Promise<void>;
  async savePlan(projectId: string, plan: Partial<ProductionPlan>): Promise<void>;
  async savePlan(planOrProjectId: ProductionPlan | string, fields?: Partial<ProductionPlan>): Promise<void> {
    const plan = planToSave(planOrProjectId, fields);
    await this.ensurePlans();
    await this.pool.query(
      `INSERT INTO plans (project_id, doc) VALUES ($1, $2::jsonb) ON CONFLICT (project_id) DO UPDATE SET doc = excluded.doc`,
      [plan.project_id, JSON.stringify(plan)],
    );
  }

  private createUnderLock(schema: string): Promise<void> {
    return (async () => {
      const client = await this.pool.connect();
      try {
        await client.query("BEGIN");
        await client.query("SELECT pg_advisory_xact_lock($1)", [SCHEMA_LOCK_KEY]);
        await client.query(schema);
        await client.query("COMMIT");
      } catch (err) {
        await client.query("ROLLBACK").catch(() => {});
        throw err;
      } finally {
        client.release();
      }
    })();
  }

  async writeHeartbeat(hb: Heartbeat): Promise<void> {
    if (!isOn("factory_activity")) return;
    await this.ensureHeartbeats();
    await this.pool.query(
      `INSERT INTO heartbeats (host, pid, doc) VALUES ($1, $2, $3::jsonb)
       ON CONFLICT (host, pid) DO UPDATE SET doc = excluded.doc`,
      [hb.host, hb.pid, JSON.stringify(hb)],
    );
  }

  async listHeartbeats(): Promise<Heartbeat[]> {
    if (!isOn("factory_activity")) return [];
    await this.ensureHeartbeats();
    const r = await this.pool.query(`SELECT doc FROM heartbeats ORDER BY host, pid`);
    return r.rows.map((row: Row) => row.doc as Heartbeat);
  }
}
