import type { Project } from "./types.ts";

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

/** Link to the ticket on the forge. `repo` may be "owner/name" or a full URL (self-hosted). */
export function ticketUrl(project: Project | undefined, n: number): string | null {
  if (!project) return null;
  const base = /^https?:\/\//.test(project.repo)
    ? project.repo.replace(/\/$/, "")
    : `${project.forge === "gitlab" ? "https://gitlab.com" : "https://github.com"}/${project.repo}`;
  return project.forge === "gitlab" ? `${base}/-/issues/${n}` : `${base}/issues/${n}`;
}
