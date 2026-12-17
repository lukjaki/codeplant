import type { JobState, JobSummary, PlanLayout } from "./types.ts";

/**
 * The production plan chart model (flag `production_plan`). Pure: no DOM types, so the root
 * tests can import it. PlanView draws what this module computes.
 */

export type Stage = "plan" | "implement" | "verify" | "review" | "human";

export const STAGES: readonly Stage[] = ["plan", "implement", "verify", "review", "human"];

export const STAGE_LABELS: Record<Stage, string> = {
  plan: "plan",
  implement: "implement",
  verify: "verify",
  review: "review",
  human: "waiting for a human",
};

const STAGE_OF: Partial<Record<JobState, Stage>> = {
  grilling: "plan",
  reproducing: "plan",
  planning: "plan",
  implementing: "implement",
  verifying: "verify",
  reviewing: "review",
  shipping: "review",
};

/** The stage colour of a state: every waiting or finished state waits for a human. */
export function stageOf(state: JobState): Stage {
  return STAGE_OF[state] ?? "human";
}

function duration(ms: number): string {
  const min = Math.round(ms / 60_000);
  if (min < 60) return `${min}m`;
  const h = Math.round((min / 60) * 10) / 10;
  return `${h}h`;
}

/** The estimate label of a bar, for example "est. 1h–3h", or "est. 2h" for a single value. */
export function estimateLabel(start: string, endLow: string, endHigh: string): string {
  const low = duration(Date.parse(endLow) - Date.parse(start));
  const high = duration(Date.parse(endHigh) - Date.parse(start));
  return low === high ? `est. ${low}` : `est. ${low}–${high}`;
}

export interface ChartBar {
  job_id: string;
  label: string;
  stage: Stage;
  start: number;
  end_low: number;
  end_high: number;
  estimate: string;
  moved: boolean;
}

export interface ChartRow {
  ticket: number;
  label: string;
  /** The ticket's own bar; null for a split ticket. */
  bar: ChartBar | null;
  /** Split parts, in dependency order. */
  parts: ChartBar[];
}

export interface BandSegment {
  start: number;
  end: number;
  in_use: number;
  over: boolean;
}

export interface ChartModel {
  from: number;
  to: number;
  now: number;
  rows: ChartRow[];
  windows: { start: number; end: number }[];
  band: BandSegment[];
  project_limit: number;
  global_limit: number;
  global_in_use: number;
}

type PlanJob = Pick<JobSummary, "id" | "ticket_number" | "state" | "parent_job_id"> & { depends_on?: unknown };

const dependsOn = (job: PlanJob | undefined): string[] =>
  Array.isArray(job?.depends_on) ? job.depends_on.filter((d): d is string => typeof d === "string") : [];

/** Bars of split parts in dependency order; ties keep the plan order. */
function dependencyOrder(parts: ChartBar[], deps: Map<string, string[]>): ChartBar[] {
  const out: ChartBar[] = [];
  const left = [...parts];
  while (left.length) {
    const ids = new Set(left.map((b) => b.job_id));
    const next = left.findIndex((b) => (deps.get(b.job_id) ?? []).every((d) => !ids.has(d)));
    out.push(...left.splice(next < 0 ? 0 : next, 1));
  }
  return out;
}

/** The job a bar belongs to: the bar's own fields first, then the jobs list. */
interface BarJob {
  ticket: number | null;
  parent: string | null;
}

/** The chart: one row per ticket with split parts as sub-rows, the windows and the concurrency band. */
export function chartModel(layout: PlanLayout, jobs: readonly PlanJob[]): ChartModel {
  const byId = new Map(jobs.map((j) => [j.id, j]));
  const barIds = new Set(layout.bars.map((b) => b.job_id));
  const info = (id: string): BarJob => {
    const bar = layout.bars.find((b) => b.job_id === id);
    const job = byId.get(id);
    let parent = bar?.parent_job_id ?? job?.parent_job_id ?? null;
    // A split part is named after its parent: <parent id>-<letter>.
    const named = /^(.+)-[a-z]$/.exec(id)?.[1];
    if (!parent && !job && named && (byId.has(named) || barIds.has(named))) parent = named;
    return { ticket: bar?.ticket_number ?? job?.ticket_number ?? null, parent };
  };
  /** The ticket of the job at the root of the split, so every part shares its parent's row. */
  const rootTicket = (id: string): number => {
    let cur = id;
    const seen = new Set<string>();
    for (let p = info(cur).parent; p && !seen.has(p); p = info(cur).parent) {
      seen.add(cur);
      cur = p;
    }
    return info(cur).ticket ?? info(id).ticket ?? 0;
  };
  const now = Date.parse(layout.now);
  const rows = new Map<number, ChartRow>();
  for (const b of layout.bars) {
    const ticket = rootTicket(b.job_id);
    const bar: ChartBar = {
      job_id: b.job_id,
      label: b.job_id,
      stage: b.stage ?? stageOf(b.state),
      start: Date.parse(b.start),
      end_low: Date.parse(b.end_low),
      end_high: Date.parse(b.end_high),
      estimate: estimateLabel(b.start, b.end_low, b.end_high),
      moved: b.moved,
    };
    const row = rows.get(ticket) ?? { ticket, label: `#${ticket}`, bar: null, parts: [] };
    if (info(b.job_id).parent) row.parts.push(bar);
    else row.bar = bar;
    rows.set(ticket, row);
  }
  const deps = new Map(layout.bars.map((b) => [b.job_id, b.depends_on ?? dependsOn(byId.get(b.job_id))]));
  for (const row of rows.values()) row.parts = dependencyOrder(row.parts, deps);
  const bars = [...rows.values()].flatMap((r) => [...(r.bar ? [r.bar] : []), ...r.parts]);
  const windows = layout.windows.map((w) => ({ start: Date.parse(w.start), end: Date.parse(w.end) }));
  const from = Math.min(now, ...bars.map((b) => b.start), ...windows.map((w) => w.start));
  const to = Math.max(now + 3_600_000, ...bars.map((b) => b.end_high), ...windows.map((w) => w.end));
  return {
    from,
    to,
    now,
    rows: [...rows.values()],
    windows,
    band: concurrencyBand(bars, layout.concurrency.project_limit),
    project_limit: layout.concurrency.project_limit,
    global_limit: layout.concurrency.global_limit,
    global_in_use: layout.concurrency.global_in_use,
  };
}

/** Slots in use per time segment: the bars that overlap the segment, against the project limit. */
export function concurrencyBand(bars: readonly Pick<ChartBar, "start" | "end_high">[], limit: number): BandSegment[] {
  const edges = [...new Set(bars.flatMap((b) => [b.start, b.end_high]))].sort((a, b) => a - b);
  const out: BandSegment[] = [];
  for (let i = 0; i + 1 < edges.length; i++) {
    const [start, end] = [edges[i]!, edges[i + 1]!];
    const in_use = bars.filter((b) => b.start < end && b.end_high > start).length;
    if (in_use) out.push({ start, end, in_use, over: in_use > limit });
  }
  return out;
}

/** The projects whose plan endpoint answers 200 (the flag is on). The plan tab shows only for these. */
export async function planProjects(ids: readonly string[], probe: (id: string) => Promise<unknown>): Promise<string[]> {
  const ok = await Promise.all(ids.map((id) => probe(id).then(() => true, () => false)));
  return ids.filter((_, i) => ok[i]);
}
