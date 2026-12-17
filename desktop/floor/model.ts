import type { FloorProject, FloorSnapshot } from "../src/floor.js";
import { isActive, needsAttention, type JobInfo } from "../src/jobs.js";

export interface Factory {
  offline: boolean;
  id: string;
  name: string;
  index: number;
  project?: FloorProject;
  x: number;
  y: number;
  lines: Line[];
  tickets: Ticket[];
  wait: number;
  active: number;
}
export interface Line {
  idx: number;
  name: string;
  tickets: Ticket[];
}
export interface Ticket {
  id: string;
  num: number;
  title: string;
  job: JobInfo;
  repo: Factory;
  line: Line;
  wait: boolean;
  active: boolean;
  stage: number;
  row: number;
  slot: number;
}

export const steps = ["Spec", "Plan", "Build", "Test", "Review", "Merge"];
const stations = new Map<string, [string, number]>([
  ["grilling", ["grill", 0]],
  ["awaiting_reply", ["grill", 0]],
  ["awaiting_approval", ["grill", 0]],
  ["reproducing", ["reproduce", 0]],
  ["awaiting_repro_confirmation", ["reproduce", 0]],
  ["planning", ["plan", 1]],
  ["awaiting_plan_approval", ["plan", 1]],
  ["implementing", ["implement", 2]],
  ["verifying", ["implement", 3]],
  ["reviewing", ["review", 4]],
  ["in_review", ["review", 4]],
  ["shipping", ["review", 5]],
  ["queued_for_merge", ["review", 5]],
  ["awaiting_release", ["review", 5]],
]);

export function desc(t: Ticket): string {
  const state = t.job.queued_reason ? "queued · " + t.job.queued_reason : t.job.state;
  return (state.charAt(0).toUpperCase() + state.slice(1)).replaceAll("_", " ");
}

export function factories(data: FloorSnapshot): Factory[] {
  const projects = new Map(data.projects.map((p) => [p.id, p]));
  const grouped = new Map<string, JobInfo[]>(data.projects.map((p) => [p.id, []]));
  for (const job of data.jobs) {
    if (!grouped.has(job.project_id)) grouped.set(job.project_id, []);
    grouped.get(job.project_id)!.push(job);
  }
  const columns = Math.ceil(Math.sqrt(grouped.size));
  const rows = Math.ceil(grouped.size / columns);
  return [...grouped].map(([id, jobs], index) => {
    const project = projects.get(id);
    const agents = project?.agents ?? {};
    const col = (index % columns) - (columns - 1) / 2;
    const row = Math.floor(index / columns) - (rows - 1) / 2;
    const repo: Factory = {
      id,
      name: id,
      project,
      index,
      offline: data.status !== "live",
      x: (col - row) * 410,
      y: (col + row) * 207,
      lines: [],
      tickets: [],
      wait: 0,
      active: 0,
    };
    function getLine(name: string) {
      let line = repo.lines.find((l) => l.name === name);
      if (!line) {
        line = { idx: repo.lines.length, name, tickets: [] };
        repo.lines.push(line);
      }
      return line;
    }
    for (const name of Object.values(agents)) getLine(name);
    if (!repo.lines.length) getLine("Agent unreported");
    for (const job of jobs) {
      const [station, stage] = stations.get(job.state) ?? ["implement", 2];
      const line = getLine(agents[station] ?? "Agent unreported");
      const wait = needsAttention(job.state);
      const active = !job.queued_reason && isActive(job.state);
      const kind = job.work_type === "bug" ? "Bug fix" : job.work_type === "feature" ? "Feature" : "Ticket";
      const title = job.parent_job_id ? kind + " · " + job.id : kind;
      const row = Math.floor(line.tickets.length / 10);
      const used = new Set(line.tickets.slice(row * 10).map((t) => t.slot));
      const ideal = [0, 2, 4, 6, 8, 9][stage] ?? 4;
      const slots = Array.from({ length: 10 }, (_, n) => n).filter((n) => !used.has(n));
      const slot = slots.reduce((a, b) => (Math.abs(b - ideal) < Math.abs(a - ideal) ? b : a));
      const t: Ticket = { id: job.id, num: job.ticket_number, title, job, repo, line, wait, active, stage, row, slot };
      line.tickets.push(t);
      repo.tickets.push(t);
      if (wait) repo.wait++;
      if (active) repo.active++;
    }
    return repo;
  });
}
