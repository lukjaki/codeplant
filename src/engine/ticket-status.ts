import { isOn } from "../flags.js";
import type { Job, JobState } from "../store/types.js";
import type { Ctx } from "./ctx.js";

/** The one place that maps a job state to the status label its ticket carries (null: no label). */
const LABEL_FOR_STATE: Record<JobState, string | null> = {
  grilling: "codeplant:grilling",
  awaiting_reply: "codeplant:grilling",
  awaiting_approval: "codeplant:awaiting-approval",
  awaiting_repro_confirmation: "codeplant:awaiting-approval",
  awaiting_plan_approval: "codeplant:awaiting-approval",
  awaiting_release: "codeplant:awaiting-approval",
  reproducing: "codeplant:in-progress",
  planning: "codeplant:in-progress",
  implementing: "codeplant:in-progress",
  verifying: "codeplant:in-progress",
  reviewing: "codeplant:in-progress",
  shipping: "codeplant:in-progress",
  in_review: "codeplant:in-review",
  queued_for_merge: "codeplant:in-review",
  escalated: "codeplant:escalated",
  merged: "codeplant:done",
  done: "codeplant:done",
  abandoned: null,
  declined: null,
};

/** Every status label codeplant manages on tickets. The `codeplant` trigger label is not one of them. */
export const STATUS_LABELS: readonly string[] = [...new Set(Object.values(LABEL_FOR_STATE).filter((l): l is string => l !== null))];

/** The ticket a job talks on: its own sub-issue when it has one and `sub_issues` is on, else its ticket. */
export function jobTicket(job: Job): number {
  if (isOn("sub_issues") && job.sub_issue != null) return job.sub_issue;
  return job.ticket_number;
}

export function statusLabel(state: JobState): string | null {
  return LABEL_FOR_STATE[state];
}

/** The label `job` shows in state `to`: an approved part that waits for its dependencies is in progress (`sub_issues` on). */
function labelFor(job: Job, to: JobState): string | null {
  if (isOn("sub_issues") && job.sub_issue != null && job.plan_approved && to === "awaiting_plan_approval") return "codeplant:in-progress";
  return statusLabel(to);
}

/**
 * Make the ticket show the job's new state: exactly one status label (none for abandoned or
 * declined), and close the ticket once its work has merged (after every split sibling).
 * Best effort: a forge failure is recorded as a `ticket_status` event and never thrown.
 */
export async function syncTicketStatus(ctx: Ctx, job: Job, to: JobState): Promise<void> {
  const failed = (action: string, err: unknown, label?: string): Promise<void> =>
    ctx.event(job, "ticket_status", { action, ...(label ? { label } : {}), error: err instanceof Error ? err.message : String(err) }).catch(() => {});
  const attempt = async (action: string, fn: () => Promise<void>, label?: string): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      await failed(action, err, label);
    }
  };
  try {
    const forge = ctx.forge(job);
    const ticket = jobTicket(job);
    const target = { kind: "ticket" as const, number: ticket };
    const want = labelFor(job, to);

    let labels: string[] | undefined;
    try {
      labels = (await forge.getTicket(ticket)).labels;
    } catch (err) {
      await failed("read", err);
    }
    if (labels) {
      if (want && !labels.includes(want)) await attempt("add", () => forge.addLabels(target, [want]), want);
      for (const l of labels) {
        if (l !== want && STATUS_LABELS.includes(l)) await attempt("remove", () => forge.removeLabel(target, l), l);
      }
    }

    if (to === "merged" && isOn("sub_issues") && job.sub_issue != null) {
      await attempt("close", () => forge.closeTicket(ticket));
    }
    if (to === "merged" && (await allSiblingsMerged(ctx, job))) {
      await attempt("close", () => forge.closeTicket(job.ticket_number));
    }
  } catch (err) {
    await failed("sync", err);
  }
}

/** A split child's ticket closes only when every sibling has merged; a plain job's at once. */
async function allSiblingsMerged(ctx: Ctx, job: Job): Promise<boolean> {
  if (!job.parent_job_id) return true;
  const siblings = (await ctx.store.listJobs({ projectId: job.project_id })).filter((j) => j.parent_job_id === job.parent_job_id);
  return siblings.every((s) => s.id === job.id || s.state === "merged");
}
