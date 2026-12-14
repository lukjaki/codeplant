import type { Project } from "./config.js";
import type { Forge } from "./forge/types.js";
import type { BaselineChangeRequest, Store } from "./store.js";

/**
 * Human-baseline collection (started at M0 so the comparison has weeks of data by the
 * pilot). M0 records merged change requests and reverts. Bisect-based defect attribution
 * arrives in M2 and will use the same table.
 */
export async function collectBaseline(project: Project, forge: Forge, store: Store, since: Date): Promise<number> {
  const merged = await forge.listMergedChangeRequests(since);
  for (const cr of merged) {
    const revert = detectRevert(cr.title, cr.body);
    store.upsertBaseline({
      project_id: project.id,
      number: cr.number,
      title: cr.title,
      author: cr.author,
      merged_at: cr.mergedAt,
      head_ref: cr.headRef,
      is_factory: cr.headRef.startsWith("codeplant/"),
      is_revert: revert.isRevert,
      reverts_number: revert.revertsNumber,
    });
  }
  return merged.length;
}

/** GitHub's revert button produces `Revert "<title>"` with "Reverts owner/repo#123" in the body. */
export function detectRevert(title: string, body: string): { isRevert: boolean; revertsNumber: number | null } {
  const isRevert = /^revert\b/i.test(title.trim());
  if (!isRevert) return { isRevert: false, revertsNumber: null };
  const m = /reverts\s+(?:[\w.-]+\/[\w.-]+)?#(\d+)/i.exec(body);
  return { isRevert: true, revertsNumber: m ? Number(m[1]) : null };
}

export interface BaselineSummary {
  group: "human" | "factory";
  merged: number;
  reverted: number;
  revertRate: number;
}

/** Revert rate per group: merged non-revert change requests that a later revert points to. */
export function summarizeBaseline(rows: BaselineChangeRequest[]): BaselineSummary[] {
  const revertedNumbers = new Set(rows.filter((r) => r.is_revert && r.reverts_number !== null).map((r) => r.reverts_number!));
  return (["human", "factory"] as const).map((group) => {
    const members = rows.filter((r) => !r.is_revert && r.is_factory === (group === "factory"));
    const reverted = members.filter((r) => revertedNumbers.has(r.number)).length;
    return { group, merged: members.length, reverted, revertRate: members.length ? reverted / members.length : 0 };
  });
}
