import { cpSync, existsSync, mkdirSync, rmSync } from "node:fs";
import { dirname, join } from "node:path";
import type { Repro } from "../contract/schemas.js";
import type { Recipe } from "../recipe.js";
import { renderAttributionProposal } from "../render.js";
import { type Attribution, CAUSE_CLASSES, type CauseClass, type Job } from "../store/types.js";
import { exec, git } from "../util/exec.js";
import type { Ctx } from "./ctx.js";

/**
 * Defect attribution (ADR-0011): bisect the base branch with the bug's reproduction test to
 * find the commit that introduced the defect, map it to its change request, and propose the
 * attribution on the ticket. An approver confirms with `/attribute #<n> <cause>`.
 */
export async function bisectIntroducing(
  repo: string,
  commits: string[],
  failsAt: (sha: string) => Promise<boolean>,
): Promise<string | null> {
  // commits: oldest → newest. The newest must fail; find the first failing one.
  if (!commits.length) return null;
  if (await failsAt(commits[0]!)) return null; // already broken at the window start: inconclusive
  let lo = 0; // known good
  let hi = commits.length - 1; // known bad
  while (hi - lo > 1) {
    const mid = (lo + hi) >> 1;
    if (await failsAt(commits[mid]!)) hi = mid;
    else lo = mid;
  }
  return commits[hi]!;
}

export async function proposeAttribution(ctx: Ctx, job: Job, workspace: string, repro: Repro, recipe: Recipe): Promise<void> {
  if (repro.mode !== "automated" || !repro.test || !recipe.commands.test_select) return;
  const project = ctx.project(job);
  const forge = ctx.forge(job);
  const since = new Date(Date.now() - project.limits.attribution_window_days * 86_400_000).toISOString();
  const log = await git(workspace, "rev-list", "--first-parent", "--reverse", `--since=${since}`, job.base_sha!);
  const commits = log.split("\n").filter(Boolean);
  // Include the parent of the oldest commit as the "good" anchor when it exists.
  const anchor = commits.length ? (await exec("git", ["rev-parse", `${commits[0]}^`], { cwd: workspace })).stdout.trim() : "";
  if (anchor && /^[0-9a-f]{40}$/.test(anchor)) commits.unshift(anchor);
  if (commits.length < 2) return;

  const testSrc = join(workspace, repro.test.file);
  const dir = ctx.scratch(job, "bisect");
  await exec("git", ["worktree", "remove", "--force", dir], { cwd: workspace });
  rmSync(dir, { recursive: true, force: true });
  mkdirSync(dirname(dir), { recursive: true });
  await git(workspace, "worktree", "add", "--detach", "--force", dir, commits[commits.length - 1]!);
  const run = await ctx.shellRun(job);
  const timeout = recipe.timeouts.command_seconds * 1000;
  const cmd = recipe.commands.test_select.replaceAll("{tag}", repro.ac);
  const failsAt = async (sha: string) => {
    await git(dir, "checkout", "--quiet", "--force", sha);
    await git(dir, "clean", "-fdq", "-e", "node_modules");
    mkdirSync(dirname(join(dir, repro.test!.file)), { recursive: true });
    cpSync(testSrc, join(dir, repro.test!.file));
    if (recipe.commands.install) await run(recipe.commands.install, dir, timeout, "egress");
    const r = await run(cmd, dir, timeout, "none");
    return r.code !== 0 && `${r.stdout}\n${r.stderr}`.includes(repro.test!.expected_failure);
  };
  try {
    if (!existsSync(testSrc)) return;
    const sha = await bisectIntroducing(dir, commits, failsAt);
    if (!sha) {
      await ctx.event(job, "attribution", { status: "inconclusive" });
      return;
    }
    const crs = await forge.changeRequestsForCommit(sha);
    const comment = await forge.postComment(job.ticket_number, renderAttributionProposal(sha, crs, CAUSE_CLASSES));
    const factoryCrs = new Set((await ctx.store.listJobs({ projectId: project.id })).map((j) => j.cr_number).filter((n) => n !== null));
    await ctx.store.upsertAttribution({
      project_id: project.id,
      source: forge.ticketRef(job.ticket_number),
      kind: "defect",
      change_request: crs[0] ?? 0,
      introducing_sha: sha,
      is_factory: crs.some((n) => factoryCrs.has(n)),
      cause: null,
      status: "proposed",
      confirmed_by: null,
      proposal_comment_id: comment,
      ticket: job.ticket_number,
      created_at: new Date().toISOString(),
    });
    await ctx.event(job, "attribution", { status: "proposed", sha, change_requests: crs });
  } finally {
    await exec("git", ["worktree", "remove", "--force", dir], { cwd: workspace });
  }
}

/** `/attribute #12 implementation-bug`, `/attribute none`. */
export function parseAttribute(arg: string): { reject: true } | { reject: false; number: number | null; cause: CauseClass | null } | null {
  const a = arg.trim();
  if (/^none\b/i.test(a)) return { reject: true };
  const m = /^(?:#?(\d+))?\s*([a-z-]+)?\s*$/i.exec(a);
  if (!m) return null;
  const cause = m[2] ? (CAUSE_CLASSES.find((c) => c === m[2]!.toLowerCase()) ?? null) : null;
  if (m[2] && !cause) return null;
  return { reject: false, number: m[1] ? Number(m[1]) : null, cause };
}

/** Apply `/attribute` to the proposed attribution for this ticket. */
export async function applyAttribute(ctx: Ctx, job: Job, author: string, arg: string): Promise<string | null> {
  const project = ctx.project(job);
  const ref = ctx.forge(job).ticketRef(job.ticket_number);
  const parsed = parseAttribute(arg);
  if (!parsed) return `could not parse "/attribute ${arg}" (use "#<n> <cause>" or "none"; causes: ${CAUSE_CLASSES.join(", ")})`;
  const existing = (await ctx.store.listAttributions(project.id)).find((a) => a.source === ref && a.kind === "defect");
  const base: Attribution = existing ?? {
    project_id: project.id,
    source: ref,
    kind: "defect",
    change_request: 0,
    introducing_sha: null,
    is_factory: false,
    cause: null,
    status: "proposed",
    confirmed_by: null,
    ticket: job.ticket_number,
    created_at: new Date().toISOString(),
  };
  if (parsed.reject) {
    await ctx.store.upsertAttribution({ ...base, status: "rejected", confirmed_by: author });
  } else {
    const number = parsed.number ?? base.change_request;
    if (!number) return "no change request given and none was proposed";
    const factoryCrs = new Set((await ctx.store.listJobs({ projectId: project.id })).map((j) => j.cr_number));
    await ctx.store.upsertAttribution({
      ...base,
      change_request: number,
      is_factory: factoryCrs.has(number) || base.is_factory,
      cause: parsed.cause ?? base.cause,
      status: "confirmed",
      confirmed_by: author,
    });
  }
  await ctx.event(job, "attribution", { status: parsed.reject ? "rejected" : "confirmed", by: author });
  return null;
}
