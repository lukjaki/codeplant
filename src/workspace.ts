import { appendFileSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import type { Project } from "./config.js";
import { exec, git } from "./util/exec.js";

export const IN_DIR = ".codeplant/in";
export const OUT_DIR = ".codeplant/out";
const EXCLUDES = ["/.codeplant/in/", "/.codeplant/out/"];

import type { ChangedFile } from "./checks.js";
export type { ChangedFile };

/**
 * Create (or reuse) the job's git worktree on branch codeplant/<ticket>, based on the
 * latest base branch. Local mode only; server mode uses a container per job (M3).
 */
export async function ensureWorktree(
  project: Project,
  dataDir: string,
  jobId: string,
  branch: string,
): Promise<{ path: string; branch: string; baseSha: string }> {
  const path = join(dataDir, "worktrees", jobId);
  const repo = project.local_path;
  await exec("git", ["fetch", project.remote, project.base_branch], { cwd: repo, timeoutMs: 120_000 });
  const remoteRef = `${project.remote}/${project.base_branch}`;
  const hasRemote = (await exec("git", ["rev-parse", "--verify", "--quiet", remoteRef], { cwd: repo })).code === 0;
  const baseSha = await git(repo, "rev-parse", hasRemote ? remoteRef : project.base_branch);
  if (!existsSync(path)) {
    mkdirSync(join(dataDir, "worktrees"), { recursive: true });
    await git(repo, "worktree", "add", "-B", branch, path, baseSha);
  }
  await ensureExcludes(repo);
  return { path, branch, baseSha };
}

/** Keep codeplant's I/O folders out of every commit and diff. */
async function ensureExcludes(repo: string): Promise<void> {
  let common = await git(repo, "rev-parse", "--git-common-dir");
  if (!isAbsolute(common)) common = join(repo, common);
  const file = join(common, "info", "exclude");
  mkdirSync(join(common, "info"), { recursive: true });
  const current = existsSync(file) ? readFileSync(file, "utf8") : "";
  const missing = EXCLUDES.filter((e) => !current.split("\n").includes(e));
  if (missing.length) appendFileSync(file, `${current.endsWith("\n") || !current ? "" : "\n"}${missing.join("\n")}\n`);
}

/** Empty .codeplant/in and .codeplant/out before a station run. */
export function resetIO(workspace: string): { inDir: string; outDir: string } {
  const inDir = join(workspace, IN_DIR);
  const outDir = join(workspace, OUT_DIR);
  rmSync(inDir, { recursive: true, force: true });
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(inDir, { recursive: true });
  mkdirSync(outDir, { recursive: true });
  return { inDir, outDir };
}

/** Every path that differs from `baseSha`: committed, staged, unstaged and untracked. */
export async function changedFiles(workspace: string, baseSha: string): Promise<ChangedFile[]> {
  const tracked = await git(workspace, "diff", "--name-status", "--no-renames", baseSha);
  const untracked = await git(workspace, "ls-files", "--others", "--exclude-standard");
  const out: ChangedFile[] = [];
  for (const line of tracked.split("\n").filter(Boolean)) {
    const [status, ...rest] = line.split("\t");
    out.push({ status: status ?? "?", path: rest.join("\t") });
  }
  for (const path of untracked.split("\n").filter(Boolean)) out.push({ status: "?", path });
  return out;
}

/** Paths changed in the working tree relative to HEAD (uncommitted work). */
export async function uncommittedFiles(workspace: string): Promise<string[]> {
  // Not via git(): porcelain lines start with a significant space that trimming would eat.
  const r = await exec("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: workspace });
  if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim()}`);
  return r.stdout
    .split("\n")
    .filter(Boolean)
    .map((l) => l.slice(3));
}

/** Throw away uncommitted changes (used when a read-only station touched the repo). */
export async function discardUncommitted(workspace: string): Promise<void> {
  await git(workspace, "reset", "--hard", "--quiet");
  await git(workspace, "clean", "-fd", "--quiet");
}

/** Commit everything as the codeplant identity. Returns false when there was nothing to commit. */
export async function commitAll(workspace: string, message: string): Promise<boolean> {
  await git(workspace, "add", "-A");
  const staged = await exec("git", ["diff", "--cached", "--quiet"], { cwd: workspace });
  if (staged.code === 0) return false;
  await git(
    workspace,
    "-c",
    "user.name=codeplant",
    "-c",
    "user.email=codeplant@users.noreply.github.com",
    "commit",
    "--quiet",
    "-m",
    message,
  );
  return true;
}

/** Copy a station run's I/O into the job archive (data_dir/jobs/<id>/<run>/). */
export function archiveRun(workspace: string, archiveDir: string): void {
  mkdirSync(archiveDir, { recursive: true });
  for (const dir of [IN_DIR, OUT_DIR]) {
    const src = join(workspace, dir);
    if (existsSync(src)) cpSync(src, join(archiveDir, dir.split("/").pop()!), { recursive: true });
  }
}

/** Make the worktree match the remote job branch (someone else pushed to it). */
export async function resetToRemoteBranch(workspace: string, project: Project, branch: string): Promise<string> {
  await git(workspace, "fetch", project.remote, branch);
  await git(workspace, "reset", "--hard", "--quiet", `${project.remote}/${branch}`);
  return git(workspace, "rev-parse", "HEAD");
}

export async function headSha(workspace: string): Promise<string> {
  return git(workspace, "rev-parse", "HEAD");
}

const IDENTITY = ["-c", "user.name=codeplant", "-c", "user.email=codeplant@users.noreply.github.com"];

export type RebaseStep = { done: true } | { done: false; output: string };

/** Start a rebase onto the latest base. On a stop, the rebase stays open for resolution. */
export async function startRebase(workspace: string, project: Project): Promise<RebaseStep> {
  await exec("git", ["fetch", project.remote, project.base_branch], { cwd: workspace, timeoutMs: 120_000 });
  const r = await exec("git", [...IDENTITY, "rebase", `${project.remote}/${project.base_branch}`], { cwd: workspace });
  return r.code === 0 ? { done: true } : { done: false, output: (r.stderr || r.stdout).trim() };
}

/** Continue an open rebase. It can stop again on the next commit. */
export async function continueRebase(workspace: string): Promise<RebaseStep> {
  const r = await exec("git", [...IDENTITY, "rebase", "--continue"], { cwd: workspace, env: { ...process.env, GIT_EDITOR: "true" } });
  return r.code === 0 ? { done: true } : { done: false, output: (r.stderr || r.stdout).trim() };
}

export async function abortRebase(workspace: string): Promise<void> {
  if (await rebaseInProgress(workspace)) await exec("git", ["rebase", "--abort"], { cwd: workspace });
}

export async function rebaseInProgress(workspace: string): Promise<boolean> {
  for (const dir of ["rebase-merge", "rebase-apply"]) {
    let path = await git(workspace, "rev-parse", "--git-path", dir);
    if (!isAbsolute(path)) path = join(workspace, path);
    if (existsSync(path)) return true;
  }
  return false;
}

/** Paths git reports as unmerged (conflicting). */
export async function unmergedFiles(workspace: string): Promise<string[]> {
  return (await git(workspace, "diff", "--name-only", "--diff-filter=U")).split("\n").filter(Boolean);
}

/** The files that still have a line starting with <<<<<<< or >>>>>>>. */
export function filesWithConflictMarkers(workspace: string, files: string[]): string[] {
  return files.filter((f) => {
    const path = join(workspace, f);
    return existsSync(path) && /^(<<<<<<<|>>>>>>>)/m.test(readFileSync(path, "utf8"));
  });
}

/** Stage files, including deletions. */
export async function stageFiles(workspace: string, files: string[]): Promise<void> {
  if (files.length) await git(workspace, "add", "-A", "--", ...files);
}

/** `git status --porcelain` lines by path, so a later call shows which paths changed in between. */
export async function statusByPath(workspace: string): Promise<Map<string, string>> {
  const r = await exec("git", ["status", "--porcelain", "--untracked-files=all"], { cwd: workspace });
  if (r.code !== 0) throw new Error(`git status failed: ${r.stderr.trim()}`);
  return new Map(r.stdout.split("\n").filter(Boolean).map((l) => [l.slice(3), l.slice(0, 2)]));
}
