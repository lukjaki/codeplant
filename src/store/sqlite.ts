import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { isOn } from "../flags.js";
import {
  type Attribution,
  type BaselineChangeRequest,
  type Heartbeat,
  type Job,
  type JobEvent,
  type JobPatch,
  type JobState,
  type JobStore,
  emptyPlan,
  newJob,
  type ProductionPlan,
  planToSave,
  TERMINAL_STATES,
} from "./types.js";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS jobs (
  id TEXT PRIMARY KEY,
  project_id TEXT NOT NULL,
  ticket_number INTEGER NOT NULL,
  state TEXT NOT NULL,
  doc TEXT NOT NULL,
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS jobs_project_state ON jobs (project_id, state);
CREATE TABLE IF NOT EXISTS events (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  job_id TEXT NOT NULL,
  project_id TEXT NOT NULL,
  ts TEXT NOT NULL,
  type TEXT NOT NULL,
  data TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS events_job ON events (job_id, seq);
CREATE TABLE IF NOT EXISTS baseline_change_requests (
  project_id TEXT NOT NULL,
  number INTEGER NOT NULL,
  doc TEXT NOT NULL,
  PRIMARY KEY (project_id, number)
);
CREATE TABLE IF NOT EXISTS attributions (
  project_id TEXT NOT NULL,
  source TEXT NOT NULL,
  change_request INTEGER NOT NULL,
  doc TEXT NOT NULL,
  PRIMARY KEY (project_id, source)
);
`;

/** Created on the first heartbeat call while `factory_activity` is on, so a flag-off store stays as before. */
const HEARTBEATS_SCHEMA = `
CREATE TABLE IF NOT EXISTS heartbeats (
  host TEXT NOT NULL,
  pid INTEGER NOT NULL,
  doc TEXT NOT NULL,
  PRIMARY KEY (host, pid)
);
`;

/** Created on first use (flag `production_plan`), so a flag-off store stays as before. */
const PLANS_SCHEMA = `CREATE TABLE IF NOT EXISTS plans (project_id TEXT PRIMARY KEY, doc TEXT NOT NULL);`;

type Row = Record<string, unknown>;

/** Local-mode store: node:sqlite, jobs as JSON documents (no migrations for new fields). */
export class SqliteStore implements JobStore {
  private readonly db: DatabaseSync;
  private heartbeatsReady = false;
  private plansReady = false;

  constructor(
    path: string,
    private readonly now: () => Date = () => new Date(),
  ) {
    if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec("PRAGMA journal_mode = WAL;");
    this.db.exec(SCHEMA);
  }

  private toJob(row: Row | undefined): Job | undefined {
    return row ? (JSON.parse(String(row.doc)) as Job) : undefined;
  }

  async createJob(projectId: string, ticketNumber: number, init: JobPatch & { id?: string } = {}): Promise<Job> {
    const job = newJob(projectId, ticketNumber, this.now().toISOString(), init);
    this.db
      .prepare(`INSERT INTO jobs (id, project_id, ticket_number, state, doc, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
      .run(job.id, projectId, ticketNumber, job.state, JSON.stringify(job), job.created_at, job.updated_at);
    return job;
  }

  async getJob(id: string): Promise<Job | undefined> {
    return this.toJob(this.db.prepare(`SELECT doc FROM jobs WHERE id = ?`).get(id) as Row | undefined);
  }

  async findJobByTicket(projectId: string, ticketNumber: number): Promise<Job | undefined> {
    const rows = this.db
      .prepare(`SELECT doc FROM jobs WHERE project_id = ? AND ticket_number = ? ORDER BY created_at, id`)
      .all(projectId, ticketNumber) as Row[];
    return rows.map((r) => this.toJob(r)!).find((j) => !j.parent_job_id);
  }

  async listJobs(opts: { projectId?: string; activeOnly?: boolean; states?: JobState[] } = {}): Promise<Job[]> {
    const where: string[] = [];
    const params: string[] = [];
    if (opts.projectId) {
      where.push("project_id = ?");
      params.push(opts.projectId);
    }
    if (opts.activeOnly) where.push(`state NOT IN (${TERMINAL_STATES.map(() => "?").join(",")})`), params.push(...TERMINAL_STATES);
    if (opts.states?.length) where.push(`state IN (${opts.states.map(() => "?").join(",")})`), params.push(...opts.states);
    const sql = `SELECT doc FROM jobs ${where.length ? `WHERE ${where.join(" AND ")}` : ""} ORDER BY created_at, id`;
    return (this.db.prepare(sql).all(...params) as Row[]).map((r) => this.toJob(r)!);
  }

  async updateJob(id: string, patch: JobPatch): Promise<Job> {
    const current = await this.getJob(id);
    if (!current) throw new Error(`no job ${id}`);
    const defined = Object.fromEntries(Object.entries(patch).filter(([, v]) => v !== undefined));
    const next: Job = { ...current, ...defined, updated_at: this.now().toISOString() };
    this.db
      .prepare(`UPDATE jobs SET state = ?, doc = ?, updated_at = ? WHERE id = ?`)
      .run(next.state, JSON.stringify(next), next.updated_at, id);
    return next;
  }

  async appendEvent(jobId: string, type: string, data: Record<string, unknown> = {}): Promise<JobEvent> {
    const row = this.db.prepare(`SELECT project_id FROM jobs WHERE id = ?`).get(jobId) as Row | undefined;
    const projectId = row ? String(row.project_id) : "";
    const ts = this.now().toISOString();
    const r = this.db
      .prepare(`INSERT INTO events (job_id, project_id, ts, type, data) VALUES (?, ?, ?, ?, ?)`)
      .run(jobId, projectId, ts, type, JSON.stringify(data));
    return { seq: Number(r.lastInsertRowid), job_id: jobId, project_id: projectId, ts, type, data };
  }

  private toEvent(r: Row): JobEvent {
    return {
      seq: Number(r.seq),
      job_id: String(r.job_id),
      project_id: String(r.project_id),
      ts: String(r.ts),
      type: String(r.type),
      data: JSON.parse(String(r.data)) as Record<string, unknown>,
    };
  }

  async listEvents(jobId: string): Promise<JobEvent[]> {
    return (this.db.prepare(`SELECT * FROM events WHERE job_id = ? ORDER BY seq`).all(jobId) as Row[]).map((r) => this.toEvent(r));
  }

  async listAllEvents(opts: { afterSeq?: number; limit?: number; projectIds?: string[] } = {}): Promise<JobEvent[]> {
    const limit = Math.min(Math.max(opts.limit ?? 500, 1), 5000);
    const params: (string | number)[] = [opts.afterSeq ?? 0];
    let filter = "";
    if (opts.projectIds) {
      if (!opts.projectIds.length) return [];
      filter = ` AND project_id IN (${opts.projectIds.map(() => "?").join(",")})`;
      params.push(...opts.projectIds);
    }
    params.push(limit);
    return (this.db.prepare(`SELECT * FROM events WHERE seq > ?${filter} ORDER BY seq LIMIT ?`).all(...params) as Row[]).map((r) =>
      this.toEvent(r),
    );
  }

  async upsertBaseline(cr: BaselineChangeRequest): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO baseline_change_requests (project_id, number, doc) VALUES (?, ?, ?)
         ON CONFLICT (project_id, number) DO UPDATE SET doc = excluded.doc`,
      )
      .run(cr.project_id, cr.number, JSON.stringify(cr));
  }

  async listBaseline(projectId: string): Promise<BaselineChangeRequest[]> {
    return (
      this.db.prepare(`SELECT doc FROM baseline_change_requests WHERE project_id = ? ORDER BY number`).all(projectId) as Row[]
    ).map((r) => JSON.parse(String(r.doc)) as BaselineChangeRequest);
  }

  async upsertAttribution(a: Attribution): Promise<void> {
    this.db
      .prepare(
        `INSERT INTO attributions (project_id, source, change_request, doc) VALUES (?, ?, ?, ?)
         ON CONFLICT (project_id, source) DO UPDATE SET change_request = excluded.change_request, doc = excluded.doc`,
      )
      .run(a.project_id, a.source, a.change_request, JSON.stringify(a));
  }

  async listAttributions(projectId: string): Promise<Attribution[]> {
    return (
      this.db.prepare(`SELECT doc FROM attributions WHERE project_id = ? ORDER BY rowid`).all(projectId) as Row[]
    ).map((r) => JSON.parse(String(r.doc)) as Attribution);
  }

  private ensureHeartbeats(): void {
    if (this.heartbeatsReady) return;
    this.db.exec(HEARTBEATS_SCHEMA);
    this.heartbeatsReady = true;
  }

  async writeHeartbeat(hb: Heartbeat): Promise<void> {
    if (!isOn("factory_activity")) return;
    this.ensureHeartbeats();
    this.db
      .prepare(`INSERT INTO heartbeats (host, pid, doc) VALUES (?, ?, ?) ON CONFLICT (host, pid) DO UPDATE SET doc = excluded.doc`)
      .run(hb.host, hb.pid, JSON.stringify(hb));
  }

  async listHeartbeats(): Promise<Heartbeat[]> {
    if (!isOn("factory_activity")) return [];
    this.ensureHeartbeats();
    return (this.db.prepare(`SELECT doc FROM heartbeats ORDER BY host, pid`).all() as Row[]).map(
      (r) => JSON.parse(String(r.doc)) as Heartbeat,
    );
  }

  private ensurePlans(): void {
    if (this.plansReady) return;
    this.db.exec(PLANS_SCHEMA);
    this.plansReady = true;
  }

  async getPlan(projectId: string): Promise<ProductionPlan> {
    this.ensurePlans();
    const row = this.db.prepare(`SELECT doc FROM plans WHERE project_id = ?`).get(projectId) as Row | undefined;
    return row ? { ...emptyPlan(projectId), ...(JSON.parse(String(row.doc)) as ProductionPlan) } : emptyPlan(projectId);
  }

  async savePlan(plan: ProductionPlan): Promise<void>;
  async savePlan(projectId: string, plan: Partial<ProductionPlan>): Promise<void>;
  async savePlan(planOrProjectId: ProductionPlan | string, fields?: Partial<ProductionPlan>): Promise<void> {
    const plan = planToSave(planOrProjectId, fields);
    this.ensurePlans();
    this.db
      .prepare(`INSERT INTO plans (project_id, doc) VALUES (?, ?) ON CONFLICT (project_id) DO UPDATE SET doc = excluded.doc`)
      .run(plan.project_id, JSON.stringify(plan));
  }

  async close(): Promise<void> {
    this.db.close();
  }
}
