import type { JobEvent, JobState, JobSummary } from "../src/types.ts";

export function summary(id: string, state: JobState, extra: Partial<JobSummary> = {}): JobSummary {
  return {
    id,
    project_id: "p",
    ticket_number: Number(/\d+/.exec(id)?.[0] ?? 1),
    state,
    work_type: "feature",
    parent_job_id: null,
    repair_attempts: 0,
    cost_usd: 0,
    cr_url: null,
    escalation_reason: null,
    created_at: "2026-01-01T00:00:00.000Z",
    updated_at: "2026-01-01T00:00:00.000Z",
    ...extra,
  };
}

let seq = 0;
export function resetSeq(): void {
  seq = 0;
}
export function ev(job_id: string, type: string, data: Record<string, unknown> = {}, tsSec = seq + 1): JobEvent {
  seq += 1;
  return { seq, job_id, project_id: "p", ts: new Date(Date.UTC(2026, 0, 1, 0, 0, tsSec)).toISOString(), type, data };
}
export function st(job_id: string, from: JobState, to: JobState): JobEvent {
  return ev(job_id, "state", { from, to });
}
