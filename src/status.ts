import { type Project, QUIET_MINUTES_DEFAULT } from "./config.js";
import { ticketUrl } from "./forge/urls.js";
import { summary, summaryAt } from "./jobs.js";
import { priorityClock, priorityText } from "./priority.js";
import {
  type Heartbeat,
  type Job,
  type JobActivity,
  type JobState,
  type JobStore,
  PLAN_REASONS,
  type PlanReason,
  type QueuedReason,
  TERMINAL_STATES,
  WAITING_STATES,
} from "./store/types.js";

/** Finished jobs younger than this appear under "recently finished". */
const RECENT_MS = 24 * 60 * 60 * 1000;
const FINISHED_STATES: readonly JobState[] = ["merged", "abandoned", "declined"];

export type JobSummary = ReturnType<typeof summary>;
export type WaitingItem = JobSummary & { link: string; commands: string[] };
export type Activity = "working" | "queued" | "factory_not_running";
/** How long the running station has been silent: quiet past quiet_minutes, stalled past stall_minutes. */
export type ActivityLabel = "active" | "quiet" | "stalled";
/** Set only while `factory_activity` is on (buildStatus gets a FactoryView). */
export interface ActivityFields {
  activity?: Activity;
  queued_reason?: QueuedReason | null;
  /** Readable text: the queued reason, or null for working and factory_not_running. */
  reason?: string | null;
  /** How long the live run has worked, for `working` jobs only. */
  working_seconds?: number;
  /** The next four are set only for a job whose `activity` field is not null. */
  station_seconds?: number;
  last_activity_seconds?: number;
  last_action?: string;
  label?: ActivityLabel;
}
export type InProgressItem = JobSummary & { station: string; since: string; running_seconds: number } & ActivityFields;
export type FinishedItem = JobSummary & { finished_at: string };
export interface ProjectStatus {
  project_id: string;
  waiting: WaitingItem[];
  in_progress: InProgressItem[];
  recently_finished: FinishedItem[];
}

/** The commands a human can comment on a waiting job. */
export function commandsFor(job: Job): string[] {
  switch (job.state) {
    case "awaiting_reply":
      return ["reply", "/abandon"];
    case "awaiting_approval":
      return ["/approve-spec", "/revise", "/abandon"];
    case "awaiting_repro_confirmation":
      return ["/confirm-repro", "/revise", "/abandon"];
    case "awaiting_plan_approval":
      return ["/approve-plan", "/replan", "/abandon"];
    case "escalated":
      return [
        "/retry",
        ...(job.approved_spec_hash ? ["/replan"] : []),
        ...(job.spec_hash && !job.parent_job_id ? ["/revise"] : []),
        "/abandon",
      ];
    case "in_review":
      return ["/fix", "/merge", "/abandon"];
    default:
      return [];
  }
}

/** The `factory` object of `status --json`. */
export interface FactoryStatus {
  running: boolean;
  last_tick_at: string | null;
  pid: number | null;
  host: string | null;
  poll_interval_seconds: number | null;
}

/** What the heartbeats say: the factory line, the jobs that fresh records list, and the last sign of life. */
export interface FactoryView {
  factory: FactoryStatus;
  /** Job id → the live run that a fresh record lists. */
  working: ReadonlyMap<string, { station: string; started_at: string }>;
  /** last_tick_at of the chosen record, or its written_at when it has not ticked; null with no record. */
  seen_at: string | null;
}

/** A record is fresh while it is younger than 3 × its own recorded poll interval (never the config's). */
export function isFresh(hb: Heartbeat, now: Date): boolean {
  return now.getTime() - Date.parse(hb.written_at) < 3 * hb.poll_interval_seconds * 1000;
}

/** Derives the factory line and the working jobs from the heartbeat records (D1, D2). */
export function buildFactory(heartbeats: readonly Heartbeat[], now: Date): FactoryView {
  const newest = (list: readonly Heartbeat[]) =>
    list.reduce<Heartbeat | undefined>((best, hb) => (!best || Date.parse(hb.written_at) > Date.parse(best.written_at) ? hb : best), undefined);
  const fresh = heartbeats.filter((hb) => isFresh(hb, now));
  const chosen = newest(fresh) ?? newest(heartbeats);
  const working = new Map<string, { station: string; started_at: string }>();
  for (const hb of fresh) for (const j of hb.jobs) if (!working.has(j.job_id)) working.set(j.job_id, { station: j.station, started_at: j.started_at });
  return {
    factory: {
      running: fresh.length > 0,
      last_tick_at: chosen?.last_tick_at ?? null,
      pid: chosen?.pid ?? null,
      host: chosen?.host ?? null,
      poll_interval_seconds: chosen?.poll_interval_seconds ?? null,
    },
    working,
    seen_at: chosen ? (chosen.last_tick_at ?? chosen.written_at) : null,
  };
}

const REASON_TEXT: Record<Exclude<QueuedReason, "dependency" | PlanReason>, string> = {
  global_limit: "concurrency limit (max_concurrent_jobs)",
  project_limit: "project concurrency limit",
  budget: "monthly budget reached",
  review_queue: "review queue full",
  usage_limit: "the agent's usage limit is reached",
  file_overlap: "another started job plans to change the same files",
  priority: "waiting behind a job of higher priority",
};

/** The activity of one in-progress job (D4, D5). `byId` finds the jobs a dependency names. */
function activityOf(job: Job, view: FactoryView, byId: ReadonlyMap<string, Job>, now: Date): ActivityFields {
  const queued_reason = job.queued_reason ?? null;
  if (!view.factory.running) return { activity: "factory_not_running", queued_reason, reason: null };
  const live = view.working.get(job.id);
  if (live) {
    const working_seconds = Math.max(0, Math.round((now.getTime() - Date.parse(live.started_at)) / 1000));
    return { activity: "working", queued_reason, reason: null, working_seconds };
  }
  if (job.state === "queued_for_merge") return { activity: "queued", queued_reason, reason: "in the merge queue" };
  if (queued_reason === "dependency") {
    const dep = job.depends_on.find((id) => byId.get(id)?.state !== "merged");
    return { activity: "queued", queued_reason, reason: dep ? `waiting for ${dep} to merge` : "waiting for a dependency to merge" };
  }
  if (queued_reason === "usage_limit" && job.note?.startsWith("held: usage limit")) {
    return { activity: "queued", queued_reason, reason: job.note.slice("held: ".length) };
  }
  if (queued_reason === "file_overlap" && job.note) return { activity: "queued", queued_reason, reason: job.note };
  if (queued_reason && PLAN_REASONS.includes(queued_reason)) return { activity: "queued", queued_reason, reason: job.queued_text ?? null };
  if (queued_reason) return { activity: "queued", queued_reason, reason: REASON_TEXT[queued_reason as keyof typeof REASON_TEXT] };
  return { activity: "queued", queued_reason, reason: "waiting for the next tick" };
}

const secondsSince = (iso: string, now: Date) => Math.max(0, Math.round((now.getTime() - Date.parse(iso)) / 1000));

/** The label of a station run from its silence. Both limits are inclusive. */
export function activityLabel(
  activity: JobActivity,
  limits: { quiet_minutes?: number; stall_minutes: number },
  now: Date,
): ActivityLabel {
  const silent = secondsSince(activity.at, now);
  if (silent >= limits.stall_minutes * 60) return "stalled";
  if (silent >= (limits.quiet_minutes ?? QUIET_MINUTES_DEFAULT) * 60) return "quiet";
  return "active";
}

/** The time in station, the silence, the latest action and the label of a job with activity. */
function jobActivityOf(job: Job, project: Project, now: Date): ActivityFields {
  if (!job.activity) return {};
  return {
    station_seconds: secondsSince(job.activity.station_started_at, now),
    last_activity_seconds: secondsSince(job.activity.at, now),
    last_action: job.activity.action,
    label: activityLabel(job.activity, project.limits, now),
  };
}

/**
 * Groups each configured project's jobs for `codeplant status`. `latestStateTs` maps a job id to the
 * ts of its latest 'state' event; a job without one falls back to created_at.
 */
export function buildStatus(
  projects: Project[],
  jobs: Job[],
  latestStateTs: ReadonlyMap<string, string>,
  now: Date,
  activity?: FactoryView,
): ProjectStatus[] {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const clock = priorityClock(projects, now);
  return projects.map((project) => {
    const out: ProjectStatus = { project_id: project.id, waiting: [], in_progress: [], recently_finished: [] };
    for (const job of jobs.filter((j) => j.project_id === project.id)) {
      const since = latestStateTs.get(job.id) ?? job.created_at;
      if (FINISHED_STATES.includes(job.state)) {
        if (now.getTime() - Date.parse(since) < RECENT_MS) out.recently_finished.push({ ...summaryAt(clock)(job), finished_at: since });
      } else if (TERMINAL_STATES.includes(job.state)) {
        continue;
      } else if (WAITING_STATES.includes(job.state) && job.state !== "queued_for_merge") {
        const link = job.state === "in_review" && job.cr_url ? job.cr_url : ticketUrl(project, job.ticket_number);
        out.waiting.push({ ...summaryAt(clock)(job), link, commands: commandsFor(job) });
      } else {
        out.in_progress.push({
          ...summaryAt(clock)(job),
          station: job.state === "queued_for_merge" ? "merge queue" : job.state,
          since,
          running_seconds: Math.max(0, Math.round((now.getTime() - Date.parse(since)) / 1000)),
          ...(activity ? { ...activityOf(job, activity, byId, now), ...jobActivityOf(job, project, now) } : {}),
        });
      }
    }
    return out;
  });
}

/**
 * The data of `status --json` with `factory_activity` on, for the given projects only.
 * The CLI and `GET /api/status` both call it, so both return the same shape.
 */
export async function collectFactoryStatus(
  store: JobStore,
  projects: Project[],
  now: Date,
): Promise<{ view: FactoryView; projects: ProjectStatus[] }> {
  const ids = new Set(projects.map((p) => p.id));
  const jobs = (await store.listJobs({ activeOnly: false })).filter((j) => ids.has(j.project_id));
  const latestStateTs = new Map<string, string>();
  for (const job of jobs) {
    const last = (await store.listEvents(job.id)).filter((e) => e.type === "state").at(-1);
    if (last) latestStateTs.set(job.id, last.ts);
  }
  const view = buildFactory(await store.listHeartbeats(), now);
  return { view, projects: buildStatus(projects, jobs, latestStateTs, now, view) };
}

function duration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 24 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d ${h % 24}h`;
}

/** Plain text for humans: one section per project, an explicit line for each empty group. */
export function formatStatusText(status: ProjectStatus[]): string {
  return `${formatGroups(status, (j) => `    ${j.id}${priorityPart(j)}  ${j.station}  for ${duration(j.running_seconds)}`).join("\n")}\n`;
}

/** "  p1 (aged from p2)" after the job id, only when the item has the priority fields (flag `ticket_priority`). */
function priorityPart(j: JobSummary): string {
  return j.priority && j.effective_priority ? `  ${priorityText(j.priority, j.effective_priority)}` : "";
}

function formatGroups(status: ProjectStatus[], inProgressLine: (j: InProgressItem) => string): string[] {
  const lines: string[] = [];
  for (const p of status) {
    if (lines.length) lines.push("");
    lines.push(`${p.project_id}`);
    lines.push("  waiting on you:");
    if (!p.waiting.length) lines.push("    nothing waiting");
    for (const w of p.waiting) lines.push(`    ${w.id}${priorityPart(w)}  ${w.state}  ${w.link}`, `      comment: ${w.commands.join(", ")}`);
    lines.push("  in progress:");
    if (!p.in_progress.length) lines.push("    nothing in progress");
    for (const j of p.in_progress) lines.push(inProgressLine(j));
    lines.push("  finished in the last 24 hours:");
    if (!p.recently_finished.length) lines.push("    nothing finished");
    for (const f of p.recently_finished) lines.push(`    ${f.id}  ${f.state}  at ${f.finished_at}`);
  }
  if (!lines.length) lines.push("no projects configured");
  return lines;
}

/** One pretty-printed JSON array, one object per configured project, with a trailing newline. */
export function formatStatusJson(status: ProjectStatus[]): string {
  return `${JSON.stringify(status, null, 2)}\n`;
}

/** `status --json` with `factory_activity` on: one indented `{ factory, projects }` object (D6). */
export function formatFactoryStatusJson(factory: FactoryStatus, projects: ProjectStatus[]): string {
  return `${JSON.stringify({ factory, projects }, null, 2)}\n`;
}

const pad = (n: number) => String(n).padStart(2, "0");

/** Local HH:MM, with the local date in front when the day is before today. */
function clockTime(iso: string, now: Date): string {
  const t = new Date(iso);
  const hhmm = `${pad(t.getHours())}:${pad(t.getMinutes())}`;
  const sameDay = t.getFullYear() === now.getFullYear() && t.getMonth() === now.getMonth() && t.getDate() === now.getDate();
  return sameDay || t > now ? hhmm : `${t.getFullYear()}-${pad(t.getMonth() + 1)}-${pad(t.getDate())} ${hhmm}`;
}

/** The first line of `status` and, when the factory does not run, a warning with the start command. */
export function factoryLines(view: FactoryView, mode: "local" | "serve", now: Date): string[] {
  if (view.factory.running) {
    const ago = view.seen_at ? Math.max(0, Math.round((now.getTime() - Date.parse(view.seen_at)) / 1000)) : 0;
    return [`factory running (last tick ${ago} s ago)`];
  }
  const head = view.seen_at ? `factory not running since ${clockTime(view.seen_at, now)}` : "factory has not run yet";
  const command = mode === "serve" ? "codeplant serve" : "codeplant start";
  return [head, `warning: no factory process moves these jobs; run \`${command}\` to start one`];
}

/** Durations on the activity line: "N s", "N min" or "N h M min". */
function activityDuration(seconds: number): string {
  if (seconds < 60) return `${seconds} s`;
  const m = Math.floor(seconds / 60);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${m % 60} min`;
}

function activityText(j: InProgressItem): string {
  if (j.activity === "working") return `working for ${duration(j.working_seconds ?? 0)}`;
  if (j.activity === "queued") return `queued: ${j.reason ?? "waiting for the next tick"}`;
  return "factory not running";
}

/** `status` text with `factory_activity` on: the factory line, then the three groups with the activity per job. */
export function formatFactoryStatusText(view: FactoryView, status: ProjectStatus[], mode: "local" | "serve", now: Date): string {
  const groups = formatGroups(status, (j) => {
    if (j.label === undefined) return `    ${j.id}${priorityPart(j)}  ${j.station}  ${activityText(j)}`;
    const line = `    ${j.id}${priorityPart(j)}  ${j.station}  ${activityDuration(j.station_seconds ?? 0)}  last activity ${activityDuration(j.last_activity_seconds ?? 0)} ago  ${j.last_action ?? ""}`;
    return j.label === "active" ? line : `${line}  ${j.label}`;
  });
  return `${[...factoryLines(view, mode, now), ...groups].join("\n")}\n`;
}
