import { isOn } from "./flags.js";
import type { Job, JobStore } from "./store/types.js";

/** The public job shape shared by `GET /api/jobs` and `codeplant jobs --json`. */
export function summary(j: Job) {
  return {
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
  };
}

/** The jobs `codeplant jobs` lists: active ones, or all of them with `--all`. */
export function selectJobs(store: JobStore, opts: { all?: boolean }): Promise<Job[]> {
  return store.listJobs({ activeOnly: !opts.all });
}

/** One pretty-printed JSON array of job summaries, with a trailing newline. */
export function formatJobsJson(jobs: Job[]): string {
  return `${JSON.stringify(jobs.map(summary), null, 2)}\n`;
}
