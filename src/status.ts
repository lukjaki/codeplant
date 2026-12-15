import type { Project } from "./config.js";
import { ticketUrl } from "./forge/urls.js";
import { summary } from "./jobs.js";
import { type Job, type JobState, TERMINAL_STATES, WAITING_STATES } from "./store/types.js";

/** Finished jobs younger than this appear under "recently finished". */
const RECENT_MS = 24 * 60 * 60 * 1000;
const FINISHED_STATES: readonly JobState[] = ["merged", "abandoned", "declined"];

export type JobSummary = ReturnType<typeof summary>;
export type WaitingItem = JobSummary & { link: string; commands: string[] };
export type InProgressItem = JobSummary & { station: string; since: string; running_seconds: number };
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

/**
 * Groups each configured project's jobs for `codeplant status`. `latestStateTs` maps a job id to the
 * ts of its latest 'state' event; a job without one falls back to created_at.
 */
export function buildStatus(projects: Project[], jobs: Job[], latestStateTs: ReadonlyMap<string, string>, now: Date): ProjectStatus[] {
  return projects.map((project) => {
    const out: ProjectStatus = { project_id: project.id, waiting: [], in_progress: [], recently_finished: [] };
    for (const job of jobs.filter((j) => j.project_id === project.id)) {
      const since = latestStateTs.get(job.id) ?? job.created_at;
      if (FINISHED_STATES.includes(job.state)) {
        if (now.getTime() - Date.parse(since) < RECENT_MS) out.recently_finished.push({ ...summary(job), finished_at: since });
      } else if (TERMINAL_STATES.includes(job.state)) {
        continue;
      } else if (WAITING_STATES.includes(job.state) && job.state !== "queued_for_merge") {
        const link = job.state === "in_review" && job.cr_url ? job.cr_url : ticketUrl(project, job.ticket_number);
        out.waiting.push({ ...summary(job), link, commands: commandsFor(job) });
      } else {
        out.in_progress.push({
          ...summary(job),
          station: job.state === "queued_for_merge" ? "merge queue" : job.state,
          since,
          running_seconds: Math.max(0, Math.round((now.getTime() - Date.parse(since)) / 1000)),
        });
      }
    }
    return out;
  });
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
  const lines: string[] = [];
  for (const p of status) {
    if (lines.length) lines.push("");
    lines.push(`${p.project_id}`);
    lines.push("  waiting on you:");
    if (!p.waiting.length) lines.push("    nothing waiting");
    for (const w of p.waiting) lines.push(`    ${w.id}  ${w.state}  ${w.link}`, `      comment: ${w.commands.join(", ")}`);
    lines.push("  in progress:");
    if (!p.in_progress.length) lines.push("    nothing in progress");
    for (const j of p.in_progress) lines.push(`    ${j.id}  ${j.station}  for ${duration(j.running_seconds)}`);
    lines.push("  finished in the last 24 hours:");
    if (!p.recently_finished.length) lines.push("    nothing finished");
    for (const f of p.recently_finished) lines.push(`    ${f.id}  ${f.state}  at ${f.finished_at}`);
  }
  if (!lines.length) lines.push("no projects configured");
  return `${lines.join("\n")}\n`;
}

/** One pretty-printed JSON array, one object per configured project, with a trailing newline. */
export function formatStatusJson(status: ProjectStatus[]): string {
  return `${JSON.stringify(status, null, 2)}\n`;
}
