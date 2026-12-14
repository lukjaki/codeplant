import type { Me } from "./types.ts";

/** Operator actions are allowed for admins and for operators of the job's project. */
export function canOperate(me: Me | null, projectId: string): boolean {
  if (!me) return false;
  if (me.role === "admin") return true;
  return me.role === "operator" && me.operatorOf.includes(projectId);
}
