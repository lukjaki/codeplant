import { describe, expect, it } from "vitest";
import { type Project, ProjectSchema } from "../src/config.js";
import { setFlag } from "../src/flags.js";
import { formatJobsJson, jobsTableRows, summaryAt } from "../src/jobs.js";
import { priorityClock, priorityFields, priorityText } from "../src/priority.js";
import {
  buildFactory,
  buildStatus,
  formatFactoryStatusJson,
  formatFactoryStatusText,
  formatStatusJson,
  formatStatusText,
} from "../src/status.js";
import { type Job, newJob } from "../src/store/types.js";

const NOW = new Date("2026-06-01T12:00:00.000Z");
const minutesAgo = (m: number) => new Date(NOW.getTime() - m * 60_000).toISOString();
const AGED = "p1 (aged from p2)";
const PRIORITY_TEXT = /\bp[0-3]\b/;

/** One project with aging 240 and two p2 jobs runnable for 300 minutes: one waiting, one in progress. */
function setup(): { project: Project; jobs: Job[] } {
  // The project id and job ids avoid "p0".."p3", so the text checks only see priority text.
  const project = ProjectSchema.parse({
    id: "app",
    repo: "owner/repo",
    local_path: "/tmp/x",
    trigger_allowlist: ["a"],
    approvers: ["a"],
    limits: { priority_aging_minutes: 240 },
  });
  const init = { priority: "p2" as const, runnable_since: minutesAgo(300) };
  const jobs = [
    newJob("app", 1, minutesAgo(400), { ...init, state: "implementing" }),
    newJob("app", 2, minutesAgo(400), { ...init, state: "awaiting_approval" }),
  ];
  return { project, jobs };
}

/** The six outputs of `status`, `status --json` (both modes), `jobs` and `jobs --json`. */
function outputs() {
  const { project, jobs } = setup();
  const clock = priorityClock([project], NOW);
  const status = buildStatus([project], jobs, new Map(), NOW);
  const view = buildFactory([], NOW);
  const factoryStatus = buildStatus([project], jobs, new Map(), NOW, view);
  return {
    statusText: formatStatusText(status),
    factoryText: formatFactoryStatusText(view, factoryStatus, "local", NOW),
    tableRows: jobsTableRows(jobs, clock),
    statusJson: JSON.parse(formatStatusJson(status)) as { waiting: Record<string, unknown>[]; in_progress: Record<string, unknown>[] }[],
    factoryJson: JSON.parse(formatFactoryStatusJson(view.factory, factoryStatus)) as {
      projects: { waiting: Record<string, unknown>[]; in_progress: Record<string, unknown>[] }[];
    },
    jobsJson: JSON.parse(formatJobsJson(jobs, clock)) as Record<string, unknown>[],
  };
}

const jsonJobs = (o: ReturnType<typeof outputs>) => [
  ...o.statusJson.flatMap((p) => [...p.waiting, ...p.in_progress]),
  ...o.factoryJson.projects.flatMap((p) => [...p.waiting, ...p.in_progress]),
  ...o.jobsJson,
];

function expectPriorityShown(o: ReturnType<typeof outputs>) {
  expect(o.statusText).toContain(`app-1  ${AGED}  implementing`);
  expect(o.statusText).toContain(`app-2  ${AGED}  awaiting_approval`);
  expect(o.factoryText).toContain(`app-1  ${AGED}  implementing`);
  expect(o.factoryText).toContain(`app-2  ${AGED}  awaiting_approval`);
  expect(o.tableRows.map((r) => r["priority"])).toEqual([AGED, AGED]);
  const all = jsonJobs(o);
  expect(all).toHaveLength(6);
  for (const j of all) expect(j).toMatchObject({ priority: "p2", effective_priority: "p1" });
}

describe("ticket priority in status and jobs", () => {
  it("AC-20 status, status --json, jobs and jobs --json show p1 (aged from p2) for an aged p2 job", () => {
    setFlag("ticket_priority", true);
    expectPriorityShown(outputs());
  });

  it("AC-20 a job that has not aged shows its label priority only", () => {
    setFlag("ticket_priority", true);
    const { project, jobs } = setup();
    const fresh = { ...jobs[0]!, runnable_since: minutesAgo(10) };
    const clock = priorityClock([project], NOW);
    expect(jobsTableRows([fresh], clock)[0]!["priority"]).toBe("p2");
    expect(summaryAt(clock)(fresh)).toMatchObject({ priority: "p2", effective_priority: "p2" });
    expect(formatStatusText(buildStatus([project], [fresh], new Map(), NOW))).toContain("app-1  p2  implementing");
  });

  it("AC-20 priorityText and priorityFields without a clock", () => {
    expect(priorityText("p2", "p1")).toBe(AGED);
    expect(priorityText("p3", "p3")).toBe("p3");
    setFlag("ticket_priority", true);
    const { jobs } = setup();
    expect(priorityFields(jobs[0]!)).toEqual({ priority: "p2", effective_priority: "p2" });
    expect(priorityClock([], NOW).agingMinutes("unknown")).toBeNull();
  });

  it("AC-21 with the flag off the outputs have no priority text and no priority fields; with it on they do", () => {
    const off = outputs();
    for (const text of [off.statusText, off.factoryText]) expect(text).not.toMatch(PRIORITY_TEXT);
    for (const row of off.tableRows) {
      expect(row).not.toHaveProperty("priority");
      expect(Object.values(row).join(" ")).not.toMatch(PRIORITY_TEXT);
    }
    const offJson = jsonJobs(off);
    expect(offJson).toHaveLength(6);
    for (const j of offJson) {
      expect(j).not.toHaveProperty("priority");
      expect(j).not.toHaveProperty("effective_priority");
    }
    expect(Object.keys(summaryAt(priorityClock([setup().project], NOW))(setup().jobs[0]!))).toHaveLength(12);

    setFlag("ticket_priority", true);
    expectPriorityShown(outputs());
  });

  it("AC-21 with the flag off the jobs table has the same columns as before; with it on it adds priority", () => {
    const { jobs } = setup();
    expect(Object.keys(jobsTableRows(jobs)[0]!)).toEqual(["job", "state", "round", "repairs", "cost", "escalation", "cr", "updated"]);
    setFlag("ticket_priority", true);
    const on = setup();
    expect(Object.keys(jobsTableRows(on.jobs, priorityClock([on.project], NOW))[0]!)).toEqual([
      "job",
      "priority",
      "state",
      "round",
      "repairs",
      "cost",
      "escalation",
      "cr",
      "updated",
    ]);
  });
});
