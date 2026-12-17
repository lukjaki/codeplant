import { isOn } from "./flags.js";
import { type PriorityClock, priorityFields, priorityText } from "./priority.js";
import type { Job, JobStore } from "./store/types.js";

/**
 * The public job shape shared by `GET /api/jobs` and `codeplant jobs --json`. Without a clock,
 * `effective_priority` equals `priority` (flag `ticket_priority`); use `summaryAt(clock)` for aging.
 */
export function summary(j: Job) {
  return summaryAt()(j);
}

/**
 * `summary` with the priority clock, as a mapper: `jobs.map(summaryAt(clock))`. A mapper keeps
 * `.map(summary)` safe: the array index never reaches the clock parameter.
 */
export function summaryAt(clock?: PriorityClock) {
  return (j: Job) => ({
    id: j.id,
    project_id: j.project_id,
    ticket_number: j.ticket_number,
    state: j.state,
    work_type: j.work_type,
    parent_job_id: j.parent_job_id,
    repair_attempts: j.repair_attempts,
    cost_usd: j.cost_usd,
    cr_url: j.cr_url,
    escalation_reason: j.escalation_reason,
    created_at: j.created_at,
    updated_at: j.updated_at,
    // Flag `production_plan`: why the scheduler holds the job; `reason` is the plan reason text.
    ...(isOn("production_plan") ? { queued_reason: j.queued_reason ?? null, reason: j.queued_text ?? null } : {}),
    // Flag `ticket_priority`: the label priority and the priority after aging.
    ...priorityFields(j, clock),
  });
}

/** The jobs `codeplant jobs` lists: active ones, or all of them with `--all`. */
export function selectJobs(store: JobStore, opts: { all?: boolean }): Promise<Job[]> {
  return store.listJobs({ activeOnly: !opts.all });
}

/** One pretty-printed JSON array of job summaries, with a trailing newline. */
export function formatJobsJson(jobs: Job[], clock?: PriorityClock): string {
  return `${JSON.stringify(jobs.map(summaryAt(clock)), null, 2)}\n`;
}

/** The rows of the `codeplant jobs` table. Flag `ticket_priority` adds a `priority` column. */
export function jobsTableRows(jobs: Job[], clock?: PriorityClock): Record<string, string | number>[] {
  return jobs.map((j) => {
    const p = priorityFields(j, clock);
    return {
      job: j.id,
      ...(p.priority && p.effective_priority ? { priority: priorityText(p.priority, p.effective_priority) } : {}),
      state: j.state,
      round: j.round,
      repairs: j.repair_attempts,
      cost: `$${j.cost_usd.toFixed(2)}`,
      escalation: j.escalation_reason ?? "",
      cr: j.cr_url ?? "",
      updated: j.updated_at,
    };
  });
}
