/**
 * Dev mock of the codeplant server API (docs/api.md) with synthetic, ever-moving data.
 * Run: pnpm --filter @codeplant/dashboard mock   (Node >= 22.18 runs TypeScript directly)
 *
 * Env: PORT (8787), MOCK_AUTH=1 (require /auth/login first), MOCK_ROLE=viewer|operator|admin,
 *      MOCK_TICK_MS (700), MOCK_HISTORY (ticks of pre-generated history, 260).
 */
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import { existsSync, readFileSync, statSync } from "node:fs";
import { extname, join, normalize } from "node:path";
import { fileURLToPath } from "node:url";
import type {
  JobEvent,
  JobState,
  JobSummary,
  Ledger,
  Me,
  Project,
  Role,
  RunSummary,
  Station,
  StationStats,
} from "../src/types.ts";

const PORT = Number(process.env["PORT"] ?? 8787);
const AUTH = process.env["MOCK_AUTH"] === "1";
const ROLE = (process.env["MOCK_ROLE"] ?? "operator") as Role;
const TICK_MS = Number(process.env["MOCK_TICK_MS"] ?? 700);
const HISTORY = Number(process.env["MOCK_HISTORY"] ?? 260);
const MAX_ACTIVE = 9;
const DIST = fileURLToPath(new URL("../dist", import.meta.url));

// ---------- deterministic randomness ----------
let seed = 0xc0de;
function rand(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = seed;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(rand() * xs.length)]!;
const money = (lo: number, hi: number) => Math.round((lo + rand() * (hi - lo)) * 100) / 100;

// ---------- world ----------
const projects: Project[] = [
  { id: "acme-web", repo: "acme/web", forge: "github" },
  { id: "acme-api", repo: "acme-group/api", forge: "gitlab" },
];
const me: Me = { login: "dev", role: ROLE, operatorOf: ROLE === "operator" ? ["acme-web"] : [] };

type Step =
  | { kind: "state"; to: JobState }
  | { kind: "event"; type: string; data: Record<string, unknown> }
  | { kind: "run"; station: Station; files: string[] }
  | { kind: "hold"; ticks: number }
  | { kind: "split"; n: number }
  | { kind: "join" };

interface MockJob extends JobSummary {
  script: Step[];
  hold: number;
  runs: RunSummary[];
  children: string[];
  title: string;
}

const jobs = new Map<string, MockJob>();
const events: JobEvent[] = [];
const ticketNo: Record<string, number> = { "acme-web": 100, "acme-api": 40 };
let crNo = 500;
let clock = Date.now() - HISTORY * TICK_MS;
const nowIso = () => new Date(clock).toISOString();

const TITLES = [
  "Add CSV export to reports",
  "Login redirect loses query string",
  "Rate-limit the public search API",
  "Dark mode for settings page",
  "Webhook retries double-post",
  "Paginate audit log endpoint",
  "Timezone bug in invoice dates",
  "Bulk archive projects",
  "Crash when avatar URL is empty",
  "Show build status on PR list",
];
const ESCALATIONS = [
  "Verify failed twice with the same failure signature (test/auth.spec.ts › refresh token)",
  "Budget exceeded: implement station spent $4.10 of a $4.00 cap",
  "Spec changed after approval; spec hash no longer matches",
  "Holdout tests fail on base and head: suite looks misconfigured",
];

// ---------- scripts ----------
const S = (to: JobState): Step => ({ kind: "state", to });
const E = (type: string, data: Record<string, unknown>): Step => ({ kind: "event", type, data });
const R = (station: Station, files: string[]): Step => ({ kind: "run", station, files });
const H = (ticks: number): Step => ({ kind: "hold", ticks });

const grill = (): Step[] => [R("grill", ["in/ticket.md", "out/spec.md", "agent.log"]), S("awaiting_approval"), H(4 + Math.floor(rand() * 5))];
const reproduce = (): Step[] => [S("reproducing"), R("reproduce", ["in/spec.md", "out/repro.md", "out/failing-test.ts", "agent.log"]), S("awaiting_repro_confirmation"), H(4)];
const plan = (): Step[] => [S("planning"), R("plan", ["in/spec.md", "out/plan.md", "agent.log"]), S("awaiting_plan_approval"), H(3 + Math.floor(rand() * 4))];
const implement = (): Step[] => [S("implementing"), R("implement", ["in/brief.md", "out/diff.patch", "out/notes.md", "agent.log"])];
const verifyPass = (): Step[] => [S("verifying"), E("verify", { result: "pass", checks: [{ id: "tests", result: "pass" }, { id: "traceability", result: "pass" }, { id: "holdout", result: "pass" }] })];
const verifyFail = (): Step[] => [S("verifying"), E("verify", { result: "fail", checks: [{ id: "tests", result: "fail" }, { id: "traceability", result: "pass" }] })];
const review = (blocking = 0): Step[] => [
  S("reviewing"),
  E("review", { lens: "correctness", blocking, other: Math.floor(rand() * 3) }),
  E("review", { lens: "security", blocking: 0, other: Math.floor(rand() * 2) }),
];
const ship = (): Step[] => [S("shipping"), R("ship", ["out/change-request.md", "agent.log"]), S("in_review"), H(5 + Math.floor(rand() * 5))];
const mergeQ = (): Step[] => [S("queued_for_merge"), E("merge_queue", { action: "enqueued" }), H(2), E("merge_queue", { action: "batch_verify" }), H(1), E("merge_queue", { action: "merged" }), S("merged")];
const build = (): Step[] => [...implement(), ...verifyPass(), ...review(), ...ship(), ...mergeQ()];

const SCENARIOS: Record<string, () => Step[]> = {
  feature: () => [...grill(), ...plan(), ...build()],
  bug: () => [...grill(), ...reproduce(), ...plan(), ...build()],
  repair: () => [...grill(), ...plan(), ...implement(), ...verifyFail(), ...implement(), ...verifyPass(), ...review(1), ...implement(), ...verifyPass(), ...review(), ...ship(), ...mergeQ()],
  escalation: () => [
    ...grill(), ...plan(), ...implement(), ...verifyFail(), ...implement(), ...verifyFail(),
    S("escalated"),
    { kind: "event", type: "escalated", data: { reason: pick(ESCALATIONS), details: "See the verify report.", resume: "implementing" } },
    H(18), ...build(),
  ],
  split: () => [...grill(), ...plan(), { kind: "split", n: 2 }, { kind: "join" }, S("done")],
  declined: () => [S("awaiting_reply"), H(5), S("grilling"), R("grill", ["in/ticket.md", "agent.log"]), S("declined")],
};
const WEIGHTS: [string, number][] = [["feature", 3], ["bug", 2], ["repair", 2], ["escalation", 1], ["split", 1], ["declined", 1]];

// Open with one of each so every behaviour shows up early, then pick at random.
const OPENING = ["repair", "escalation", "split", "bug", "feature", "declined", "escalation", "repair"];
let spawned = 0;
function chooseScenario(): string {
  if (spawned < OPENING.length) return OPENING[spawned++]!;
  const total = WEIGHTS.reduce((a, [, w]) => a + w, 0);
  let r = rand() * total;
  for (const [name, w] of WEIGHTS) if ((r -= w) < 0) return name;
  return "feature";
}

// ---------- event emission ----------
type Client = ServerResponse;
const clients = new Set<Client>();

function summaryOf(j: MockJob): JobSummary {
  const { script: _s, hold: _h, runs: _r, children: _c, title: _t, ...rest } = j;
  return rest;
}

function emit(j: MockJob, type: string, data: Record<string, unknown>): void {
  j.updated_at = nowIso();
  const e: JobEvent = { seq: events.length + 1, job_id: j.id, project_id: j.project_id, ts: j.updated_at, type, data };
  events.push(e);
  const payload = `event: job_event\nid: ${e.seq}\ndata: ${JSON.stringify({ event: e, job: summaryOf(j) })}\n\n`;
  for (const c of clients) c.write(payload);
}

function setState(j: MockJob, to: JobState): void {
  const from = j.state;
  if (from === to) return;
  const order: JobState[] = ["implementing", "verifying", "reviewing", "in_review"];
  if (to === "implementing" && order.includes(from) && from !== "implementing") j.repair_attempts += 1;
  if (to === "reproducing") j.work_type = "bug";
  if (to === "planning" && j.work_type === null) j.work_type = "feature";
  if (to === "in_review" && !j.cr_url) {
    const p = projects.find((x) => x.id === j.project_id)!;
    j.cr_url = p.forge === "gitlab" ? `https://gitlab.com/${p.repo}/-/merge_requests/${++crNo}` : `https://github.com/${p.repo}/pull/${++crNo}`;
  }
  if (from === "escalated") j.escalation_reason = null;
  j.state = to;
  emit(j, "state", { from, to });
}

function newJob(scenario: string, parent?: MockJob, suffix?: string): MockJob {
  const project = parent ? parent.project_id : pick(projects).id;
  const n = parent ? parent.ticket_number : ++ticketNo[project]!;
  const id = parent ? `${parent.id}-${suffix}` : `${project}-${n}`;
  const ts = nowIso();
  const j: MockJob = {
    id,
    project_id: project,
    ticket_number: n,
    state: parent ? parent.state : "grilling",
    work_type: parent ? parent.work_type : null,
    parent_job_id: parent ? parent.id : null,
    repair_attempts: 0,
    cost_usd: 0,
    cr_url: null,
    escalation_reason: null,
    created_at: ts,
    updated_at: ts,
    script: SCENARIOS[scenario]!(),
    hold: 0,
    runs: [],
    children: [],
    title: parent ? `${parent.title} (part ${suffix})` : pick(TITLES),
  };
  jobs.set(id, j);
  return j;
}

function step(j: MockJob): void {
  const s = j.script[0];
  if (!s) return;
  switch (s.kind) {
    case "hold":
      j.hold = s.ticks;
      j.script.shift();
      return;
    case "join":
      if (j.children.every((c) => ["merged", "done", "abandoned"].includes(jobs.get(c)!.state))) j.script.shift();
      else j.hold = 3;
      return;
    case "state":
      j.script.shift();
      setState(j, s.to);
      return;
    case "event":
      j.script.shift();
      if (s.type === "escalated") j.escalation_reason = String(s.data["reason"]);
      emit(j, s.type, s.data);
      return;
    case "run": {
      j.script.shift();
      const cost = money(0.05, s.station === "implement" ? 1.6 : 0.5);
      j.cost_usd = Math.round((j.cost_usd + cost) * 100) / 100;
      const runNo = String(j.runs.length + 1).padStart(3, "0");
      j.runs.push({ run: `${runNo}-${s.station}`, station: s.station, files: s.files });
      emit(j, "agent_run", {
        station: s.station,
        driver: pick(["claude-code", "codex"]),
        exitCode: 0,
        timedOut: false,
        durationMs: Math.round(20_000 + rand() * 240_000),
        costUsd: cost,
      });
      return;
    }
    case "split": {
      j.script.shift();
      const kids = ["a", "b", "c"].slice(0, s.n).map((sfx) => {
        const k = newJob("feature", j, sfx);
        k.script = [...build()];
        return k;
      });
      j.children = kids.map((k) => k.id);
      emit(j, "split", { children: j.children });
      return;
    }
  }
}

function tick(): void {
  const active = [...jobs.values()].filter((j) => j.script.length > 0);
  if (active.filter((j) => !j.parent_job_id).length < MAX_ACTIVE && rand() < 0.35) {
    const j = newJob(chooseScenario());
    emit(j, "intake", { ticket: j.ticket_number, triggeredBy: pick(["label", "comment", "webhook"]) });
    return;
  }
  for (const j of active) if (j.hold > 0) j.hold--;
  const ready = active.filter((j) => j.hold === 0);
  if (ready.length === 0) return;
  step(pick(ready));
}

// pre-generate history so replay has something to show
for (let i = 0; i < HISTORY; i++) {
  tick();
  clock += TICK_MS;
}
clock = Date.now();
setInterval(() => {
  clock = Date.now();
  tick();
}, TICK_MS);

// ---------- derived views ----------
const STATIONS: Station[] = ["intake", "grill", "reproduce", "plan", "implement", "verify", "review", "ship", "merge_queue"];
const WORKING: Partial<Record<JobState, Station>> = {
  grilling: "grill", reproducing: "reproduce", planning: "plan", implementing: "implement",
  verifying: "verify", reviewing: "review", shipping: "ship",
};
const WAITING: Partial<Record<JobState, Station>> = {
  awaiting_reply: "grill", awaiting_approval: "grill", awaiting_repro_confirmation: "reproduce",
  awaiting_plan_approval: "plan", awaiting_release: "plan", in_review: "ship", queued_for_merge: "merge_queue",
};

function stationStats(): StationStats[] {
  return STATIONS.map((station) => {
    const all = [...jobs.values()];
    const runs = events.filter((e) => e.type === "agent_run" && e.data["station"] === station);
    const durs = runs.map((e) => Number(e.data["durationMs"]));
    const retries = station === "implement" ? all.filter((j) => j.repair_attempts > 0).length / Math.max(1, all.length) : station === "verify" ? events.filter((e) => e.type === "verify" && e.data["result"] === "fail").length / Math.max(1, events.filter((e) => e.type === "verify").length) : 0;
    return {
      station,
      queued: all.filter((j) => WAITING[j.state] === station).length,
      active: all.filter((j) => WORKING[j.state] === station).length,
      avgDurationMs: durs.length ? Math.round(durs.reduce((a, b) => a + b, 0) / durs.length) : 0,
      retryRate: Math.round(retries * 1000) / 1000,
      costUsd: Math.round(runs.reduce((a, e) => a + Number(e.data["costUsd"]), 0) * 100) / 100,
    };
  });
}

function ledger(projectId: string): Ledger {
  if (projectId === "acme-api") {
    return {
      project_id: projectId,
      groups: [
        { group: "human", merged: 64, reverted: 3, defects: 7, revertRate: 3 / 64, defectRate: 7 / 64 },
        { group: "factory", merged: 0, reverted: 0, defects: 0, revertRate: 0, defectRate: 0 },
      ],
      causes: [],
      leading: { acceptancePassRate: null, avgReviewRounds: null },
    };
  }
  return {
    project_id: projectId,
    groups: [
      { group: "human", merged: 212, reverted: 9, defects: 19, revertRate: 9 / 212, defectRate: 19 / 212 },
      { group: "factory", merged: 48, reverted: 1, defects: 3, revertRate: 1 / 48, defectRate: 3 / 48 },
    ],
    causes: [
      { cause: "spec-missed-case", count: 2 },
      { cause: "test-gap", count: 1 },
      { cause: "implementation-bug", count: 1 },
    ],
    leading: { acceptancePassRate: 0.91, avgReviewRounds: 1.4 },
  };
}

function runFile(j: MockJob, run: string, file: string): string | null {
  const r = j.runs.find((x) => x.run === run);
  if (!r || !r.files.includes(file)) return null;
  const head = `# ${j.title}\n\nTicket #${j.ticket_number} · ${j.project_id} · run ${run}\n\n`;
  if (file === "agent.log") {
    return [
      `[00:00] driver start station=${r.station}`,
      `[00:02] reading in/ (${r.files.filter((f) => f.startsWith("in/")).join(", ") || "none"})`,
      `[00:41] tool: run tests (12 passed, 0 failed)`,
      `[01:12] writing ${r.files.filter((f) => f.startsWith("out/")).join(", ") || "nothing"}`,
      `[01:13] exit 0`,
    ].join("\n");
  }
  if (file.endsWith(".patch")) return `diff --git a/src/report.ts b/src/report.ts\n--- a/src/report.ts\n+++ b/src/report.ts\n@@ -1,3 +1,6 @@\n+export function toCsv(rows: Row[]): string {\n+  return rows.map((r) => r.join(",")).join("\\n");\n+}\n`;
  if (file === "out/spec.md") return `${head}## Acceptance criteria\n\n- AC-1: Given a report, when exported, then a CSV downloads.\n- AC-2: Empty reports export a header row only.\n`;
  if (file === "out/plan.md") return `${head}## Plan\n\n1. Add \`toCsv\` (AC-1, AC-2)\n2. Wire the export button\n3. Tests first for both ACs\n`;
  return `${head}(synthetic ${file})\n`;
}

// ---------- http ----------
function send(res: ServerResponse, status: number, body: unknown, type = "application/json"): void {
  res.writeHead(status, { "content-type": type, "cache-control": "no-store" });
  res.end(typeof body === "string" || Buffer.isBuffer(body) ? body : JSON.stringify(body));
}

function authed(req: IncomingMessage): boolean {
  return !AUTH || /(?:^|;\s*)cp_session=mock/.test(req.headers.cookie ?? "");
}

async function body(req: IncomingMessage): Promise<Record<string, unknown>> {
  let s = "";
  for await (const chunk of req) s += String(chunk);
  try {
    return s ? (JSON.parse(s) as Record<string, unknown>) : {};
  } catch {
    return {};
  }
}

const canOperate = (projectId: string) => me.role === "admin" || (me.role === "operator" && me.operatorOf.includes(projectId));
const TERMINAL: JobState[] = ["done", "merged", "abandoned", "declined"];
const MIME: Record<string, string> = { ".html": "text/html", ".js": "text/javascript", ".css": "text/css", ".svg": "image/svg+xml", ".json": "application/json" };

const server = createServer(async (req, res) => {
  const url = new URL(req.url ?? "/", "http://localhost");
  const path = url.pathname;
  const method = req.method ?? "GET";

  if (path === "/auth/login") {
    res.writeHead(302, { "set-cookie": "cp_session=mock; HttpOnly; Path=/; SameSite=Lax", location: "/" });
    return res.end();
  }
  if (path === "/auth/logout" && method === "POST") {
    res.writeHead(204, { "set-cookie": "cp_session=; Path=/; Max-Age=0" });
    return res.end();
  }

  if (path.startsWith("/api/")) {
    if (!authed(req)) return send(res, 401, { error: "unauthenticated" });
    let m: RegExpMatchArray | null;
    if (path === "/api/me") return send(res, 200, me);
    if (path === "/api/projects") return send(res, 200, projects);
    if (path === "/api/processes") {
      // MOCK_RESTART=1 shows the restart banner for the `run` process.
      const old = { version: "0.0.1", hash: "1f3a9c2be0d47a5561c0e9d8b7a6f5e4d3c2b1a0918273645546372819a0b1c2" };
      const now = { version: "0.0.1", hash: "9e8d7c6b5a4f3e2d1c0b9a8f7e6d5c4b3a2f1e0d9c8b7a6f5e4d3c2b1a0f9e8d" };
      const restart = process.env.MOCK_RESTART === "1";
      return send(res, 200, {
        server: { restart_needed: false, start: old, current: old },
        run: { restart_needed: restart, start: old, current: restart ? now : old, updated_at: new Date().toISOString() },
      });
    }
    if (path === "/api/jobs") {
      const project = url.searchParams.get("project");
      const all = url.searchParams.get("all") === "1";
      const list = [...jobs.values()].filter((j) => (!project || j.project_id === project) && (all || !TERMINAL.includes(j.state)));
      return send(res, 200, list.map(summaryOf));
    }
    if ((m = path.match(/^\/api\/jobs\/([^/]+)\/runs\/([^/]+)\/(.+)$/))) {
      const j = jobs.get(decodeURIComponent(m[1]!));
      const text = j ? runFile(j, decodeURIComponent(m[2]!), m[3]!.split("/").map(decodeURIComponent).join("/")) : null;
      return text === null ? send(res, 404, { error: "not found" }) : send(res, 200, text, "text/plain; charset=utf-8");
    }
    if ((m = path.match(/^\/api\/jobs\/([^/]+)\/(cancel|replay)$/)) && method === "POST") {
      const j = jobs.get(decodeURIComponent(m[1]!));
      if (!j) return send(res, 404, { error: "not found" });
      if (!canOperate(j.project_id)) return send(res, 403, { error: "forbidden" });
      if (m[2] === "cancel") {
        j.script = [];
        j.hold = 0;
        setState(j, "abandoned");
      } else {
        const from = String((await body(req))["from"] ?? "");
        const tails: Record<string, () => Step[]> = {
          plan: () => [...plan(), ...build()],
          implement: build,
          verify: () => [...verifyPass(), ...review(), ...ship(), ...mergeQ()],
          review: () => [...review(), ...ship(), ...mergeQ()],
        };
        if (!tails[from]) return send(res, 400, { error: "bad from" });
        j.script = tails[from]!();
        j.hold = 0;
        step(j);
      }
      return send(res, 200, { ok: true });
    }
    if ((m = path.match(/^\/api\/jobs\/([^/]+)$/))) {
      const j = jobs.get(decodeURIComponent(m[1]!));
      if (!j) return send(res, 404, { error: "not found" });
      return send(res, 200, {
        job: { ...summaryOf(j), title: j.title, depends_on: [], branch: `codeplant/${j.ticket_number}` },
        events: events.filter((e) => e.job_id === j.id),
        runs: j.runs,
      });
    }
    if (path === "/api/events") {
      const after = Number(url.searchParams.get("after") ?? 0);
      const limit = Math.min(5000, Math.max(1, Number(url.searchParams.get("limit") ?? 500)));
      return send(res, 200, events.filter((e) => e.seq > after).slice(0, limit));
    }
    if (path === "/api/stations") return send(res, 200, stationStats());
    if (path === "/api/ledger") return send(res, 200, ledger(url.searchParams.get("project") ?? ""));
    if (path === "/api/stream") {
      res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache", connection: "keep-alive" });
      res.write(`event: hello\ndata: ${JSON.stringify({ lastSeq: events.length })}\n\n`);
      const last = Number(req.headers["last-event-id"] ?? NaN);
      if (Number.isFinite(last)) {
        for (const e of events.filter((x) => x.seq > last)) {
          const j = jobs.get(e.job_id)!;
          res.write(`event: job_event\nid: ${e.seq}\ndata: ${JSON.stringify({ event: e, job: summaryOf(j) })}\n\n`);
        }
      }
      clients.add(res);
      const ping = setInterval(() => res.write(`event: ping\ndata: {}\n\n`), 25_000);
      req.on("close", () => {
        clearInterval(ping);
        clients.delete(res);
      });
      return;
    }
    return send(res, 404, { error: "not found" });
  }

  // Serve a built dashboard if present (pnpm build && pnpm mock → http://localhost:8787).
  if (existsSync(DIST)) {
    const rel = normalize(path).replace(/^(\.\.[/\\])+/, "");
    let file = join(DIST, rel);
    if (!file.startsWith(DIST) || !existsSync(file) || statSync(file).isDirectory()) file = join(DIST, "index.html");
    return send(res, 200, readFileSync(file), MIME[extname(file)] ?? "application/octet-stream");
  }
  send(res, 404, "Run the Vite dev server (pnpm dev) or build the dashboard first.", "text/plain");
});

server.listen(PORT, "127.0.0.1", () => {
  console.log(`codeplant mock API on http://127.0.0.1:${PORT} (role=${ROLE}${AUTH ? ", auth on" : ""}); ${events.length} events of history`);
});
