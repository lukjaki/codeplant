import type { Project } from "./config.js";
import type { Forge } from "./forge/types.js";
import type { BaselineChangeRequest, JobStore } from "./store/types.js";

/**
 * Human-baseline collection (started at M0 so the comparison has weeks of data by the
 * pilot). M0 records merged change requests and reverts. Bisect-based defect attribution
 * arrives in M2 and will use the same table.
 */
export async function collectBaseline(project: Project, forge: Forge, store: JobStore, since: Date): Promise<number> {
  const merged = await forge.listMergedChangeRequests(since);
  const factoryCrs = new Set((await store.listJobs({ projectId: project.id })).map((j) => j.cr_number).filter((n) => n !== null));
  const known = new Set((await store.listAttributions(project.id)).map((a) => a.source));
  for (const cr of merged) {
    const revert = detectRevert(cr.title, cr.body);
    const isFactory = cr.headRef.startsWith("codeplant/") || factoryCrs.has(cr.number);
    // Reverts are attributed automatically to the change request they revert (ADR-0011).
    const source = `revert:${cr.number}`;
    if (revert.isRevert && revert.revertsNumber !== null && !known.has(source)) {
      const target = merged.find((m) => m.number === revert.revertsNumber);
      await store.upsertAttribution({
        project_id: project.id,
        source,
        kind: "revert",
        change_request: revert.revertsNumber,
        introducing_sha: target?.mergeSha ?? null,
        is_factory: target ? target.headRef.startsWith("codeplant/") || factoryCrs.has(target.number) : factoryCrs.has(revert.revertsNumber),
        cause: null,
        status: "confirmed",
        confirmed_by: "codeplant (revert detected)",
        created_at: cr.mergedAt,
      });
    }
    await store.upsertBaseline({
      project_id: project.id,
      number: cr.number,
      title: cr.title,
      author: cr.author,
      merged_at: cr.mergedAt,
      head_ref: cr.headRef,
      is_factory: isFactory,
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
