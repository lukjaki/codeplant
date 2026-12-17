import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { parseCommands } from "../commands.js";
import type { Config, Project } from "../config.js";
import type { Engine } from "../engine/engine.js";
import type { ForgeEvent } from "../forge/types.js";
import { webhookParser } from "../forge/webhooks.js";
import { renderPlanRemoved } from "../render.js";
import { HeartbeatWriter } from "../heartbeat.js";
import { summaryAt } from "../jobs.js";
import { type PriorityClock, priorityClock } from "../priority.js";
import { isOn } from "../flags.js";
import { buildLedger } from "../ledger.js";
import { dependencyConflicts, moveTogether, movedStartedJobs, startedImplement } from "../plan/order.js";
import { extendTonight, parseHm, startNow, windowState } from "../plan/window.js";
import { estimateFor } from "../plan/estimate.js";
import { implementStart, readHistory, stepCount } from "../plan/history.js";
import { layoutPlan } from "../plan/layout.js";
import type { SecretProvider } from "../secrets.js";
import { collectFactoryStatus } from "../status.js";
import { type Job, type JobEvent, type JobState, type JobStore, type PlanWindow, type ProductionPlan, TERMINAL_STATES, WAITING_STATES } from "../store/types.js";
import { type ProcessStatus, readRunStatus, type UpdateChecker } from "../update.js";
import { localAdmin, type Me, newState, oauthProvider, roleOf, Sessions } from "./auth.js";

export interface ServeOptions {
  config: Config;
  store: JobStore;
  engine: Engine;
  secrets: SecretProvider;
  /** Directory of the built dashboard (defaults to <package>/dashboard/dist). */
  dashboardDir?: string;
  log?: (m: string) => void;
  /** Log the `codeplant serve: <url>` line on start (default true; `codeplant start` prints its own line). */
  banner?: boolean;
  /** Write this process's heartbeat while the loop runs (flag `factory_activity`; default false). */
  heartbeat?: boolean;
  /** Watches this process's own code; `GET /api/status` reports it. */
  updateChecker?: UpdateChecker;
}

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".js": "text/javascript",
  ".css": "text/css",
  ".json": "application/json",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".woff2": "font/woff2",
};

const STATION_STATES: Record<string, JobState[]> = {
  grill: ["grilling"],
  reproduce: ["reproducing"],
  plan: ["planning"],
  implement: ["implementing"],
  verify: ["verifying"],
  review: ["reviewing"],
  ship: ["shipping"],
  merge_queue: ["queued_for_merge"],
};

const REPLAY: Record<string, JobState> = { plan: "planning", implement: "implementing", verify: "verifying", review: "reviewing" };

class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
    /** Extra fields for the error body, for example the connected items of a refused order. */
    readonly extra?: Record<string, unknown>,
  ) {
    super(message);
  }
}

/**
 * `codeplant serve` (ADR-0006, ADR-0017): forge webhooks wake the engine, the API and SSE
 * stream feed the dashboard, and OAuth sessions scope what each user can see.
 */
export class CodeplantServer {
  private server: Server | null = null;
  private readonly clients = new Set<{ res: ServerResponse; projects: string[] }>();
  private lastSeq = 0;
  private sessions: Sessions | null = null;
  private oauth: ReturnType<typeof oauthProvider> = null;
  private readonly pendingStates = new Map<string, number>();
  private wakeTimer: NodeJS.Timeout | null = null;
  private pollTimer: NodeJS.Timeout | null = null;
  private ticking = false;
  private tickAgain = false;
  private pingTimer: NodeJS.Timeout | null = null;
  private stopped = false;
  private readonly log: (m: string) => void;
  private heartbeat: HeartbeatWriter | null = null;

  constructor(private readonly opts: ServeOptions) {
    this.log = opts.log ?? (() => {});
  }

  get config(): Config {
    return this.opts.config;
  }

  /** The clock for the priority fields of job summaries (flag `ticket_priority`). */
  private priorityClock(): PriorityClock {
    return priorityClock(this.config.projects, new Date());
  }

  async start(port = this.config.server.port, host = this.config.server.host): Promise<{ port: number }> {
    const s = this.config.server;
    if (s.oauth) {
      const clientSecret = await this.opts.secrets.get(null, s.oauth.client_secret_secret);
      const sessionSecret = await this.opts.secrets.get(null, s.session_secret_secret);
      if (!clientSecret || !sessionSecret) throw new Error(`OAuth is configured: store the "${s.oauth.client_secret_secret}" and "${s.session_secret_secret}" secrets`);
      this.sessions = new Sessions(sessionSecret);
      this.oauth = oauthProvider(this.config, clientSecret);
    }
    const last = await this.opts.store.listAllEvents({ afterSeq: 0, limit: 1_000_000 });
    this.lastSeq = last.length ? last[last.length - 1]!.seq : 0;
    this.server = createServer((req, res) => {
      this.handle(req, res).catch((e: unknown) => {
        const status = e instanceof HttpError ? e.status : 500;
        if (status === 500) this.log(`server error: ${(e as Error).stack ?? e}`);
        if (!res.headersSent) this.json(res, status, { error: (e as Error).message, ...(e instanceof HttpError ? e.extra : undefined) });
        else res.end();
      });
    });
    await new Promise<void>((ok) => this.server!.listen(port, host, ok));
    const addr = this.server.address();
    const actual = typeof addr === "object" && addr ? addr.port : port;
    this.pingTimer = setInterval(() => this.broadcastRaw("event: ping\ndata: {}\n\n"), 25_000);
    if (this.opts.heartbeat) {
      this.heartbeat = new HeartbeatWriter({ store: this.opts.store, engine: this.opts.engine, pollIntervalSeconds: this.config.poll_interval_seconds, log: this.log });
      this.heartbeat.start();
    }
    this.schedulePoll();
    this.wake();
    if (this.opts.banner !== false) this.log(`codeplant serve: http://${host}:${actual}`);
    return { port: actual };
  }

  async stop(): Promise<void> {
    await this.halt();
    while (this.ticking) await new Promise((r) => setTimeout(r, 50));
    await new Promise<void>((ok) => (this.server ? this.server.close(() => ok()) : ok()));
  }

  /** Stop at once: like `stop()`, but does not wait for the running engine tick. */
  async close(): Promise<void> {
    await this.halt();
    const server = this.server;
    if (!server) return;
    await new Promise<void>((ok) => {
      server.close(() => ok());
      server.closeAllConnections();
    });
  }

  private async halt(): Promise<void> {
    this.stopped = true;
    for (const t of [this.wakeTimer, this.pollTimer]) if (t) clearTimeout(t);
    if (this.pingTimer) clearInterval(this.pingTimer);
    for (const c of this.clients) c.res.end();
    this.clients.clear();
    const heartbeat = this.heartbeat;
    this.heartbeat = null;
    await heartbeat?.stop();
  }

  // ── engine loop ────────────────────────────────────────────────────────────

  /** Run the engine soon (webhooks call this); ticks never overlap. */
  wake(delayMs = 200): void {
    if (this.stopped) return;
    if (this.wakeTimer) return;
    this.wakeTimer = setTimeout(() => {
      this.wakeTimer = null;
      void this.runTicks();
    }, delayMs);
  }

  private schedulePoll(): void {
    if (this.stopped) return;
    // Webhooks are the primary signal; polling is the fallback (missed deliveries, no webhook).
    this.pollTimer = setTimeout(() => {
      this.wake(0);
      this.schedulePoll();
    }, this.config.poll_interval_seconds * 1000);
  }

  private async runTicks(): Promise<void> {
    if (this.ticking) {
      this.tickAgain = true;
      return;
    }
    this.ticking = true;
    try {
      do {
        this.tickAgain = false;
        const moved = await this.opts.engine.runUntilIdle(50);
        void moved;
      } while (this.tickAgain && !this.stopped);
    } catch (e) {
      this.log(`engine tick failed: ${(e as Error).message}`);
    } finally {
      this.ticking = false;
    }
  }

  /** Engine onEvent hook: push new events to SSE clients. */
  async publish(): Promise<void> {
    const events = await this.opts.store.listAllEvents({ afterSeq: this.lastSeq, limit: 5000 });
    for (const e of events) {
      this.lastSeq = Math.max(this.lastSeq, e.seq);
      const job = await this.opts.store.getJob(e.job_id);
      const data = `event: job_event\nid: ${e.seq}\ndata: ${JSON.stringify({ event: e, job: job ? summaryAt(this.priorityClock())(job) : null })}\n\n`;
      for (const c of this.clients) if (c.projects.includes(e.project_id)) c.res.write(data);
    }
  }

  private broadcastRaw(text: string): void {
    for (const c of this.clients) c.res.write(text);
  }

  // ── routing ────────────────────────────────────────────────────────────────

  private async handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const url = new URL(req.url ?? "/", "http://localhost");
    const path = url.pathname;
    if (path === "/healthz") return this.json(res, 200, { ok: true });
    const hook = /^\/webhooks\/([a-z0-9-]+)$/.exec(path);
    if (hook && req.method === "POST") return this.webhook(req, res, hook[1]!);
    if (path.startsWith("/auth/")) return this.auth(req, res, url);
    if (path.startsWith("/api/")) {
      const me = this.me(req);
      if (!me) return this.json(res, 401, { error: "unauthenticated" });
      return this.api(req, res, url, me);
    }
    return this.static(res, path);
  }

  private me(req: IncomingMessage): Me | null {
    if (!this.sessions) {
      // No OAuth: loopback only, everyone is admin (local dashboard).
      const ip = req.socket.remoteAddress ?? "";
      return ip === "127.0.0.1" || ip === "::1" || ip === "::ffff:127.0.0.1" ? localAdmin(this.config) : null;
    }
    const s = this.sessions.read(req.headers.cookie);
    return s ? roleOf(this.config, s.login, s.projects) : null;
  }

  private async auth(req: IncomingMessage, res: ServerResponse, url: URL): Promise<void> {
    const base = this.config.server.base_url ?? `http://${req.headers.host}`;
    const redirect = `${base}/auth/callback`;
    if (url.pathname === "/auth/logout") {
      res.writeHead(302, { "set-cookie": this.sessions?.clear() ?? "", location: "/" });
      return void res.end();
    }
    if (!this.oauth || !this.sessions) return this.json(res, 404, { error: "OAuth is not configured; the dashboard is local-only" });
    if (url.pathname === "/auth/login") {
      const state = newState();
      this.pendingStates.set(state, Date.now());
      for (const [k, t] of this.pendingStates) if (Date.now() - t > 600_000) this.pendingStates.delete(k);
      res.writeHead(302, { location: this.oauth.authorizeUrl(state, redirect) });
      return void res.end();
    }
    if (url.pathname === "/auth/callback") {
      const state = url.searchParams.get("state") ?? "";
      const code = url.searchParams.get("code") ?? "";
      if (!this.pendingStates.delete(state) || !code) throw new HttpError(400, "invalid OAuth state");
      const user = await this.oauth.complete(code, redirect);
      const visible: string[] = [];
      for (const p of this.config.projects) if (await user.canRead(p.repo)) visible.push(p.id);
      const cookie = this.sessions.cookie(this.sessions.issue(user.login, visible), base.startsWith("https://"));
      res.writeHead(302, { "set-cookie": cookie, location: "/" });
      return void res.end();
    }
    throw new HttpError(404, "not found");
  }

  private async webhook(req: IncomingMessage, res: ServerResponse, projectId: string): Promise<void> {
    const project = this.config.projects.find((p) => p.id === projectId);
    if (!project) throw new HttpError(404, "unknown project");
    const raw = await readBody(req, 5_000_000);
    const secret = await this.opts.secrets.get(project.id, project.webhook_secret);
    if (!secret) throw new HttpError(503, "webhook secret not configured");
    const parser = webhookParser(project.forge);
    const headers = req.headers as Record<string, string | undefined>;
    if (!parser.verify(headers, raw, secret)) throw new HttpError(401, "bad signature");
    const events = parser.parse(headers, raw);
    for (const e of events) await this.onForgeEvent(project, e);
    this.json(res, 202, { accepted: events.length });
  }

  async onForgeEvent(project: Project, e: ForgeEvent): Promise<void> {
    if (e.kind === "ticket_labeled" && e.label === project.trigger_label) {
      await this.opts.engine.intakeTicket(project, e.ticket, e.actor);
    } else if (e.kind === "ticket_comment" && parseCommands(e.comment.body).some((c) => c.name === "codeplant")) {
      await this.opts.engine.intakeTicket(project, e.ticket, e.comment.author);
    }
    if (e.kind !== "ping") this.wake();
  }

  private async api(req: IncomingMessage, res: ServerResponse, url: URL, me: Me): Promise<void> {
    const { store } = this.opts;
    const path = url.pathname;
    const canSee = (projectId: string) => me.projects.includes(projectId);
    const job = async (id: string) => {
      const j = await store.getJob(id);
      if (!j || !canSee(j.project_id)) throw new HttpError(404, "no such job");
      return j;
    };
    let m: RegExpExecArray | null;

    if (isOn("production_plan") && (m = /^\/api\/projects\/([^/]+)\/plan(?:\/([a-z-]+))?$/.exec(path))) {
      return this.planApi(req, res, me, decodeURIComponent(m[1]!), m[2] ?? null);
    }

    if (req.method === "GET") {
      if (path === "/api/me") return this.json(res, 200, { login: me.login, role: me.role, operatorOf: me.operatorOf });
      if (path === "/api/status" && isOn("factory_activity")) {
        const visible = this.config.projects.filter((p) => canSee(p.id));
        const { view, projects } = await collectFactoryStatus(store, visible, new Date());
        return this.json(res, 200, { factory: view.factory, projects });
      }
      // With `factory_activity` on, the restart status moves from /api/status to /api/processes.
      if (path === "/api/status" || (path === "/api/processes" && isOn("factory_activity"))) {
        const own: ProcessStatus = this.opts.updateChecker?.status() ?? { restart_needed: false, start: null, current: null };
        return this.json(res, 200, { server: own, run: readRunStatus(this.config.data_dir) });
      }
      if (path === "/api/projects") {
        return this.json(res, 200, this.config.projects.filter((p) => canSee(p.id)).map((p) => ({ id: p.id, repo: p.repo, forge: p.forge })));
      }
      if (path === "/api/jobs") {
        const project = url.searchParams.get("project") ?? undefined;
        const jobs = await store.listJobs({ projectId: project, activeOnly: url.searchParams.get("all") !== "1" });
        return this.json(res, 200, jobs.filter((j) => canSee(j.project_id)).map(summaryAt(this.priorityClock())));
      }
      if ((m = /^\/api\/jobs\/([^/]+)$/.exec(path))) {
        const j = await job(decodeURIComponent(m[1]!));
        return this.json(res, 200, { job: j, events: await store.listEvents(j.id), runs: this.runs(j.id) });
      }
      if ((m = /^\/api\/jobs\/([^/]+)\/runs\/([^/]+)\/(.+)$/.exec(path))) {
        const j = await job(decodeURIComponent(m[1]!));
        const runsDir = join(this.config.data_dir, "jobs", j.id, "runs");
        const file = resolve(runsDir, decodeURIComponent(m[2]!), decodeURIComponent(m[3]!));
        if (!file.startsWith(runsDir + sep) || !existsSync(file) || !statSync(file).isFile()) throw new HttpError(404, "no such file");
        res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
        return void res.end(readFileSync(file));
      }
      if (path === "/api/events") {
        const after = Number(url.searchParams.get("after") ?? 0);
        const limit = Math.min(Number(url.searchParams.get("limit") ?? 500), 5000);
        const events = await store.listAllEvents({ afterSeq: after, limit, projectIds: me.projects });
        return this.json(res, 200, events);
      }
      if (path === "/api/stream") return this.stream(req, res, me);
      if (path === "/api/ledger") {
        const pid = url.searchParams.get("project") ?? this.config.projects.find((p) => canSee(p.id))?.id;
        if (!pid || !canSee(pid)) throw new HttpError(404, "no such project");
        const l = buildLedger(await store.listBaseline(pid), await store.listAttributions(pid), await store.listJobs({ projectId: pid }));
        return this.json(res, 200, {
          project_id: pid,
          groups: l.groups.map((g) => ({
            group: g.group,
            merged: g.merged,
            reverted: g.reverted,
            defects: g.defects,
            revertRate: g.merged ? g.reverted / g.merged : 0,
            defectRate: g.merged ? g.defects / g.merged : 0,
          })),
          causes: Object.entries(l.causes).map(([cause, count]) => ({ cause, count })),
          leading: { acceptancePassRate: null, avgReviewRounds: null },
          factory: l.factory,
        });
      }
      if (path === "/api/stations") return this.json(res, 200, await this.stationStats(me));
    }

    if (req.method === "POST") {
      if ((m = /^\/api\/jobs\/([^/]+)\/(cancel|replay)$/.exec(path))) {
        const j = await job(decodeURIComponent(m[1]!));
        requireOperator(me, j.project_id);
        if (TERMINAL_STATES.includes(j.state)) throw new HttpError(409, `job is ${j.state}`);
        if (m[2] === "cancel") {
          await this.opts.engine.ctx.transition(j, "abandoned", { note: `cancelled from the dashboard by ${me.login}` });
          await this.opts.engine.ctx.event(j, "command", { author: me.login, command: "cancel" });
        } else {
          const body = JSON.parse((await readBody(req, 10_000)) || "{}") as { from?: string };
          const to = REPLAY[body.from ?? ""];
          if (!to) throw new HttpError(400, `from must be one of ${Object.keys(REPLAY).join(", ")}`);
          if (!j.approved_spec_hash) throw new HttpError(409, "the spec is not approved yet");
          await this.opts.engine.ctx.event(j, "command", { author: me.login, command: "replay", from: body.from });
          await this.opts.engine.ctx.transition(j, to, { station_attempt: 0, repair_attempts: 0, last_failure_signature: null, escalation_reason: null, note: null });
        }
        await this.publish();
        this.wake();
        return this.json(res, 200, { ok: true });
      }
    }
    throw new HttpError(404, "not found");
  }

  private runs(jobId: string): { run: string; station: string; files: string[] }[] {
    const dir = join(this.config.data_dir, "jobs", jobId, "runs");
    if (!existsSync(dir)) return [];
    return readdirSync(dir)
      .sort()
      .map((run) => ({ run, station: run.replace(/^\d+-/, ""), files: listFiles(join(dir, run)) }));
  }

  private async stationStats(me: Me) {
    const { store } = this.opts;
    const jobs = (await store.listJobs({ activeOnly: true })).filter((j) => me.projects.includes(j.project_id));
    const events = await store.listAllEvents({ afterSeq: 0, limit: 1_000_000, projectIds: me.projects });
    return Object.entries(STATION_STATES).map(([station, states]) => {
      const runs = events.filter((e) => e.type === "agent_run" && e.data.station === station);
      const rejected = events.filter((e) => e.type === "output_rejected" && e.data.station === station).length;
      const working = jobs.filter((j) => states.includes(j.state)).length;
      return {
        station,
        queued: station === "merge_queue" ? working : 0,
        active: station === "merge_queue" ? 0 : working,
        avgDurationMs: runs.length ? runs.reduce((s, e) => s + Number(e.data.durationMs ?? 0), 0) / runs.length : 0,
        retryRate: runs.length ? rejected / runs.length : 0,
        costUsd: runs.reduce((s, e) => s + Number(e.data.costUsd ?? 0), 0),
      };
    });
  }

  private async stream(req: IncomingMessage, res: ServerResponse, me: Me): Promise<void> {
    res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
    res.write(`event: hello\ndata: ${JSON.stringify({ lastSeq: this.lastSeq })}\n\n`);
    const from = Number(req.headers["last-event-id"] ?? NaN);
    if (Number.isFinite(from)) {
      const missed: JobEvent[] = await this.opts.store.listAllEvents({ afterSeq: from, limit: 5000, projectIds: me.projects });
      for (const e of missed.filter((x) => x.seq <= this.lastSeq)) {
        const job = await this.opts.store.getJob(e.job_id);
        res.write(`event: job_event\nid: ${e.seq}\ndata: ${JSON.stringify({ event: e, job: job ? summaryAt(this.priorityClock())(job) : null })}\n\n`);
      }
    }
    const client = { res, projects: me.projects };
    this.clients.add(client);
    req.on("close", () => this.clients.delete(client));
  }

  private static(res: ServerResponse, path: string): void {
    const root = this.opts.dashboardDir ?? join(dirname(fileURLToPath(import.meta.url)), "..", "..", "dashboard", "dist");
    if (!existsSync(root)) {
      res.writeHead(200, { "content-type": "text/plain; charset=utf-8" });
      return void res.end("codeplant server is running. The dashboard is not built (pnpm --filter dashboard build).");
    }
    const rel = normalize(decodeURIComponent(path)).replace(/^([/\\])+/, "");
    let file = resolve(root, rel);
    if (!file.startsWith(resolve(root))) throw new HttpError(404, "not found");
    if (!existsSync(file) || !statSync(file).isFile()) file = join(root, "index.html"); // SPA fallback
    res.writeHead(200, { "content-type": MIME[extname(file)] ?? "application/octet-stream" });
    res.end(readFileSync(file));
  }

  /**
   * The production plan API (flag `production_plan`). GET reads the plan; each POST changes it,
   * for operators of the project and admins only (D4), and records a `plan` event per affected job.
   */
  private async planApi(req: IncomingMessage, res: ServerResponse, me: Me, projectId: string, action: string | null): Promise<void> {
    const { store } = this.opts;
    const project = this.config.projects.find((p) => p.id === projectId);
    if (!project || !me.projects.includes(projectId)) throw new HttpError(404, "no such project");
    const now = this.opts.engine.deps.now?.() ?? new Date();
    const plan = await store.getPlan(projectId);
    if (req.method === "GET" && action === null) {
      return this.json(res, 200, { plan, timezone: project.timezone ?? null, window_state: windowState(plan, project.timezone, now) });
    }
    if (req.method === "GET" && action === "layout") {
      const { layout, jobs } = await this.planLayout(projectId, plan, now);
      const moved = [...layout.moved].sort();
      if (moved.join() !== [...(plan.moved ?? [])].sort().join() || JSON.stringify(layout.baseline) !== JSON.stringify(plan.baseline ?? {})) {
        await store.savePlan({ ...plan, moved, baseline: layout.baseline });
      }
      const inUse = (list: readonly Job[]) => list.filter((j) => !WAITING_STATES.includes(j.state) && !TERMINAL_STATES.includes(j.state)).length;
      return this.json(res, 200, {
        // The chart groups split parts under their ticket and orders them by depends_on (not in /api/jobs).
        bars: layout.bars.map((b) => {
          const job = jobs.find((j) => j.id === b.job_id);
          return { ...b, ticket_number: job?.ticket_number ?? null, parent_job_id: job?.parent_job_id ?? null, depends_on: job?.depends_on ?? [] };
        }),
        windows: layout.windows,
        window_state: windowState(plan, project.timezone, now),
        timezone: project.timezone ?? null,
        now: now.toISOString(),
        concurrency: {
          project_in_use: inUse(jobs),
          project_limit: project.limits.max_concurrent,
          global_in_use: inUse(await store.listJobs({ activeOnly: true })),
          global_limit: this.config.max_concurrent_jobs,
        },
      });
    }
    if (req.method === "GET" && action === "backlog") {
      const issues = await this.opts.engine.deps.forge(project).listBacklog(project.trigger_label);
      return this.json(res, 200, { issues: issues.map((i) => ({ number: i.number, title: i.title, url: i.url })) });
    }
    if (req.method !== "POST" || action === null) throw new HttpError(404, "not found");
    requireOperator(me, projectId);
    const body = JSON.parse((await readBody(req, 100_000)) || "{}") as Record<string, unknown>;
    const jobs = new Map((await store.listJobs({ projectId })).map((j) => [j.id, j]));
    if (action === "backlog-add") return this.backlogAdd(res, me, project, plan, jobs, body, now);
    if (action === "backlog-remove") return this.backlogRemove(res, me, project, plan, jobs, body, now);
    let next: ProductionPlan;
    let affected: string[];
    if (action === "order") {
      const order = body.order;
      if (!Array.isArray(order) || !order.every((id): id is string => typeof id === "string")) throw new HttpError(400, "order must be a list of job ids");
      const unknown = order.filter((id) => !jobs.has(id));
      if (unknown.length || new Set(order).size !== order.length) throw new HttpError(400, `order has unknown or repeated job ids: ${unknown.join(", ")}`);
      const moved = [...new Set([...plan.order, ...order])].filter((id) => plan.order.indexOf(id) !== order.indexOf(id));
      const started = movedStartedJobs(plan.order, order, (id) => !!jobs.get(id) && startedImplement(jobs.get(id)!));
      if (started.length) throw new HttpError(409, `already past the first implement run: ${started.join(", ")}`);
      const connected = dependencyConflicts(order, jobs);
      if (connected.length) {
        throw new HttpError(409, `the order puts a job before a job it depends on; move these together: ${connected.join(", ")}`, { connected });
      }
      next = { ...plan, order };
      affected = moved;
    } else if (action === "move") {
      const ids = body.job_ids;
      const before = body.before ?? null;
      if (!Array.isArray(ids) || !ids.length || !ids.every((id): id is string => typeof id === "string" && plan.order.includes(id))) {
        throw new HttpError(400, "job_ids must be a list of job ids in the plan order");
      }
      if (before !== null && (typeof before !== "string" || !plan.order.includes(before) || ids.includes(before))) {
        throw new HttpError(400, "before must be a job id in the plan order that does not move, or null for the end");
      }
      const order = moveTogether(plan.order, ids, before, jobs);
      const started = movedStartedJobs(plan.order, order, (id) => !!jobs.get(id) && startedImplement(jobs.get(id)!));
      if (started.length) throw new HttpError(409, `already past the first implement run: ${started.join(", ")}`);
      next = { ...plan, order };
      affected = [...ids];
    } else if (action === "pin" || action === "pins") {
      const id = body.job_id;
      const at = body.at;
      if (typeof id !== "string" || !jobs.has(id)) throw new HttpError(400, "job_id must be a job of this project");
      if (at !== null && (typeof at !== "string" || Number.isNaN(Date.parse(at)))) throw new HttpError(400, "at must be an ISO date and time, or null to clear the pin");
      if (startedImplement(jobs.get(id)!)) throw new HttpError(409, `already past the first implement run: ${id}`);
      const pins = { ...plan.pins };
      if (at === null) delete pins[id];
      else pins[id] = new Date(at).toISOString();
      next = { ...plan, pins };
      affected = [id];
    } else if (action === "window") {
      const w = body.window;
      if (w !== null && !(typeof w === "object" && parseHm(String((w as PlanWindow).start)) && parseHm(String((w as PlanWindow).end)))) {
        throw new HttpError(400, "window must be {start, end} as HH:MM, or null");
      }
      next = { ...plan, window: w === null ? null : { start: (w as PlanWindow).start, end: (w as PlanWindow).end }, override: null };
      affected = plan.order;
    } else if (action === "start-now" || action === "extend") {
      const r = action === "start-now" ? startNow(plan, project.timezone, now) : extendTonight(plan, project.timezone, now, String(body.end ?? ""));
      if (!r.ok) throw new HttpError(400, r.error);
      next = { ...plan, override: r.override };
      affected = plan.order;
    } else {
      throw new HttpError(404, "not found");
    }
    next = { ...next, moved: [], baseline: {}, updated_at: now.toISOString() };
    // The new baseline is the layout right after the operator change (D16).
    next = { ...next, baseline: (await this.planLayout(projectId, next, now)).layout.baseline };
    await store.savePlan(next);
    for (const id of affected) {
      const j = jobs.get(id);
      if (j) await this.opts.engine.ctx.event(j, "plan", { author: me.login, change: action });
    }
    await this.publish();
    this.wake();
    return this.json(res, 200, { plan: next, window_state: windowState(next, project.timezone, now) });
  }

  /**
   * Add a backlog issue to the chart (AC-31). The server saves the placement first, so a webhook
   * for the new label finds it, and then adds the trigger label with its own forge access.
   */
  private async backlogAdd(
    res: ServerResponse, me: Me, project: Project, plan: ProductionPlan, jobs: Map<string, Job>, body: Record<string, unknown>, now: Date,
  ): Promise<void> {
    const { store, engine } = this.opts;
    const ticket = body.ticket;
    const before = body.before ?? null;
    if (typeof ticket !== "number" || !Number.isInteger(ticket) || ticket <= 0) throw new HttpError(400, "ticket must be an issue number");
    if (before !== null && (typeof before !== "string" || !plan.order.includes(before))) {
      throw new HttpError(400, "before must be a job id in the plan order, or null for the end");
    }
    const forge = engine.deps.forge(project);
    const backlog = await forge.listBacklog(project.trigger_label);
    if (!backlog.some((i) => i.number === ticket)) throw new HttpError(409, `#${ticket} is not an open issue without the ${project.trigger_label} label`);
    const others = (plan.backlog ?? []).filter((p) => p.ticket !== ticket);
    const next: ProductionPlan = { ...plan, backlog: [...others, { ticket, before, by: me.login, at: now.toISOString() }], updated_at: now.toISOString() };
    await store.savePlan(next);
    try {
      await forge.addLabels({ kind: "ticket", number: ticket }, [project.trigger_label]);
    } catch (err) {
      await store.savePlan({ ...next, backlog: others });
      throw new HttpError(502, `could not add the ${project.trigger_label} label: ${err instanceof Error ? err.message : String(err)}`);
    }
    const near = before === null ? undefined : jobs.get(before);
    if (near) await engine.ctx.event(near, "plan", { author: me.login, change: "backlog-add", ticket });
    await this.publish();
    this.wake();
    return this.json(res, 200, { plan: next, window_state: windowState(next, project.timezone, now) });
  }

  /**
   * Take a job off the chart (AC-32): only a ticket's top-level job before its first implement run.
   * The forge calls run first, so a forge failure answers 502 and changes nothing here.
   */
  private async backlogRemove(
    res: ServerResponse, me: Me, project: Project, plan: ProductionPlan, jobs: Map<string, Job>, body: Record<string, unknown>, now: Date,
  ): Promise<void> {
    const { store, engine } = this.opts;
    const id = body.job_id;
    const job = typeof id === "string" ? jobs.get(id) : undefined;
    if (!job) throw new HttpError(400, "job_id must be a job of this project");
    if (job.parent_job_id) throw new HttpError(409, `${job.id} is a part of a split; take the whole ticket off instead`);
    if (TERMINAL_STATES.includes(job.state)) throw new HttpError(409, `job is ${job.state}`);
    if (startedImplement(job)) throw new HttpError(409, `already past the first implement run: ${job.id}`);
    const forge = engine.deps.forge(project);
    try {
      await forge.removeLabel({ kind: "ticket", number: job.ticket_number }, project.trigger_label);
      await forge.postComment(job.ticket_number, renderPlanRemoved(me.login, project.trigger_label));
    } catch (err) {
      throw new HttpError(502, `could not update the ticket: ${err instanceof Error ? err.message : String(err)}`);
    }
    await engine.ctx.transition(job, "abandoned", { note: `taken off the production plan by ${me.login}` });
    await engine.ctx.event(job, "plan", { author: me.login, change: "backlog-remove" });
    const pins = { ...plan.pins };
    delete pins[job.id];
    const next: ProductionPlan = {
      ...plan,
      order: plan.order.filter((j) => j !== job.id),
      pins,
      backlog: (plan.backlog ?? []).filter((p) => p.ticket !== job.ticket_number),
      updated_at: now.toISOString(),
    };
    await store.savePlan(next);
    await this.publish();
    this.wake();
    return this.json(res, 200, { plan: next, window_state: windowState(next, project.timezone, now) });
  }

  /** The chart layout of a project's plan, with estimates from the project's finished jobs. */
  private async planLayout(projectId: string, plan: ProductionPlan, now: Date) {
    const { store, engine } = this.opts;
    const project = this.config.projects.find((p) => p.id === projectId)!;
    const jobs = await store.listJobs({ projectId });
    const history = await readHistory(store, engine.ctx, projectId);
    const estimates: Record<string, ReturnType<typeof estimateFor>> = {};
    const started: Record<string, string> = {};
    for (const job of jobs.filter((j) => plan.order.includes(j.id))) {
      estimates[job.id] = estimateFor(stepCount(engine.ctx, job), history);
      const at = implementStart(await store.listEvents(job.id));
      if (at) started[job.id] = at;
    }
    const layout = layoutPlan({ plan, timezone: project.timezone, now, jobs, estimates, slots: project.limits.max_concurrent, started });
    return { layout, jobs };
  }

  private json(res: ServerResponse, status: number, body: unknown): void {
    res.writeHead(status, { "content-type": "application/json" });
    res.end(JSON.stringify(body));
  }
}

function listFiles(dir: string, prefix = ""): string[] {
  const out: string[] = [];
  for (const e of readdirSync(dir, { withFileTypes: true })) {
    if (e.isDirectory()) out.push(...listFiles(join(dir, e.name), `${prefix}${e.name}/`));
    else out.push(`${prefix}${e.name}`);
  }
  return out.sort();
}

/** Changes to a project need an operator of the project or an admin (D4); local mode makes the local user an admin. */
function requireOperator(me: Me, projectId: string): void {
  if (me.role !== "admin" && !me.operatorOf.includes(projectId)) throw new HttpError(403, "operators only");
}

function readBody(req: IncomingMessage, max: number): Promise<string> {
  return new Promise((ok, fail) => {
    const chunks: Buffer[] = [];
    let size = 0;
    req.on("data", (c: Buffer) => {
      size += c.length;
      if (size > max) {
        fail(new HttpError(413, "body too large"));
        req.destroy();
      } else chunks.push(c);
    });
    req.on("end", () => ok(Buffer.concat(chunks).toString("utf8")));
    req.on("error", fail);
  });
}
