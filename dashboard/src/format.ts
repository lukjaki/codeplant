import type { Fingerprint, JobSummary, Project, Status } from "./types.ts";

/** Formatting helpers. Nulls render as an em dash. */
export const DASH = "—";

export function pct(n: number | null | undefined, digits = 1): string {
  return n === null || n === undefined || Number.isNaN(n) ? DASH : `${(n * 100).toFixed(digits)}%`;
}

export function num(n: number | null | undefined, digits = 1): string {
  return n === null || n === undefined || Number.isNaN(n) ? DASH : n.toFixed(digits);
}

export function usd(n: number | null | undefined): string {
  return n === null || n === undefined ? DASH : `$${n.toFixed(2)}`;
}

export function duration(ms: number | null | undefined): string {
  if (ms === null || ms === undefined) return DASH;
  if (ms < 1000) return `${Math.round(ms)} ms`;
  const s = ms / 1000;
  if (s < 90) return `${s.toFixed(1)} s`;
  const m = s / 60;
  return m < 90 ? `${m.toFixed(1)} min` : `${(m / 60).toFixed(1)} h`;
}

export function time(iso: string): string {
  const d = new Date(iso);
  return Number.isNaN(d.getTime()) ? iso : d.toLocaleString();
}

export function stateLabel(s: string): string {
  return s.replace(/_/g, " ");
}

/** "p1 (aged from p2)" for an aged job, "p2" otherwise, null when the server sends no priority. */
export function ticketPriorityText(job: Pick<JobSummary, "priority" | "effective_priority">): string | null {
  const effective = job.effective_priority;
  if (!effective) return null;
  const priority = job.priority ?? effective;
  return priority === effective ? priority : `${effective} (aged from ${priority})`;
}

/** Link to the ticket on the forge. `repo` may be "owner/name" or a full URL (self-hosted). */
export function ticketUrl(project: Project | undefined, n: number): string | null {
  if (!project) return null;
  const base = /^https?:\/\//.test(project.repo)
    ? project.repo.replace(/\/$/, "")
    : `${project.forge === "gitlab" ? "https://gitlab.com" : "https://github.com"}/${project.repo}`;
  return project.forge === "gitlab" ? `${base}/-/issues/${n}` : `${base}/issues/${n}`;
}

const fp = (f: Fingerprint | null) => (f ? `${f.version} (${f.hash.slice(0, 8)})` : "unknown");

/** Banner text when the server process or the `run` process runs old code; null when no restart is needed. */
export function restartBannerText(status: Status | null): string | null {
  if (!status) return null;
  const parts: string[] = [];
  if (status.server.restart_needed) parts.push(`the server process (${fp(status.server.start)} → ${fp(status.server.current)})`);
  if (status.run?.restart_needed) parts.push(`the \`codeplant run\` process (${fp(status.run.start)} → ${fp(status.run.current)})`);
  if (!parts.length) return null;
  return `The installed codeplant code changed. Restart ${parts.join(" and ")} to run the new code.`;
}
