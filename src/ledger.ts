import type { Attribution, BaselineChangeRequest, CauseClass, Job } from "./store/types.js";

export interface LedgerGroup {
  group: "human" | "factory";
  merged: number;
  reverted: number;
  defects: number;
  /** Confirmed defects + reverts per merged change request. */
  escapeRate: number;
}

export interface Ledger {
  groups: LedgerGroup[];
  causes: Partial<Record<CauseClass | "unclassified", number>>;
  pendingAttributions: number;
  factory: {
    jobs: number;
    merged: number;
    escalated: number;
    abandoned: number;
    declined: number;
    costUsd: number;
    costPerMergedUsd: number;
    repairCyclesPerMerged: number;
  };
}

/**
 * The quality ledger (ADR-0011): defects and reverts per merged change request, factory vs
 * the human baseline, plus cause classes and factory throughput and cost.
 */
export function buildLedger(baseline: BaselineChangeRequest[], attributions: Attribution[], jobs: Job[]): Ledger {
  const confirmed = attributions.filter((a) => a.status === "confirmed");
  const groups = (["human", "factory"] as const).map((group): LedgerGroup => {
    const members = baseline.filter((r) => !r.is_revert && r.is_factory === (group === "factory"));
    const numbers = new Set(members.map((m) => m.number));
    const hits = confirmed.filter((a) => numbers.has(a.change_request));
    const reverted = new Set(hits.filter((a) => a.kind === "revert").map((a) => a.change_request)).size;
    const defects = hits.filter((a) => a.kind === "defect").length;
    return { group, merged: members.length, reverted, defects, escapeRate: members.length ? (reverted + defects) / members.length : 0 };
  });
  const causes: Ledger["causes"] = {};
  for (const a of confirmed.filter((x) => x.is_factory)) {
    const k = a.cause ?? "unclassified";
    causes[k] = (causes[k] ?? 0) + 1;
  }
  const top = jobs.filter((j) => !j.parent_job_id || j.cr_number);
  const merged = jobs.filter((j) => j.state === "merged");
  const costUsd = jobs.reduce((s, j) => s + j.cost_usd, 0);
  return {
    groups,
    causes,
    pendingAttributions: attributions.filter((a) => a.status === "proposed").length,
    factory: {
      jobs: top.length,
      merged: merged.length,
      escalated: jobs.filter((j) => j.state === "escalated").length,
      abandoned: jobs.filter((j) => j.state === "abandoned").length,
      declined: jobs.filter((j) => j.state === "declined").length,
      costUsd,
      costPerMergedUsd: merged.length ? costUsd / merged.length : 0,
      repairCyclesPerMerged: 0,
    },
  };
}

/** Repair cycles come from the event log (a job's counter resets when it ships). */
export function repairCycles(events: { type: string; data: Record<string, unknown> }[]): number {
  return events.filter((e) => e.type === "state" && e.data.from !== "implementing" && e.data.to === "implementing" && e.data.from !== "planning" && e.data.from !== "awaiting_plan_approval").length;
}
