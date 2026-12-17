import { execFileSync } from "node:child_process";
import { Octokit } from "@octokit/rest";
import { isOn } from "../flags.js";
import type {
  BacklogTicket,
  ChangeRequest,
  ChangeRequestInfo,
  Comment,
  Forge,
  LabelTarget,
  MergedChangeRequest,
  MergeOptions,
  MergeResult,
  RepoAccess,
  Ticket,
  TriggeredTicket,
} from "./types.js";

/** GITHUB_TOKEN, or the token of the locally signed-in GitHub CLI. */
export function resolveGitHubToken(): string {
  const env = process.env.GITHUB_TOKEN ?? process.env.GH_TOKEN;
  if (env) return env;
  try {
    return execFileSync("gh", ["auth", "token"], { encoding: "utf8" }).trim();
  } catch {
    throw new Error("no GitHub token: set GITHUB_TOKEN or sign in with `gh auth login`");
  }
}

function httpStatus(err: unknown): number | undefined {
  if (err && typeof err === "object" && "status" in err && typeof (err as { status: unknown }).status === "number") {
    return (err as { status: number }).status;
  }
  return undefined;
}

export class GitHubForge implements Forge {
  readonly kind = "github" as const;
  private readonly owner: string;
  private readonly repo: string;

  constructor(
    fullName: string,
    private readonly octokit: Octokit,
  ) {
    const [owner, repo] = fullName.split("/");
    if (!owner || !repo) throw new Error(`invalid GitHub repo "${fullName}"`);
    this.owner = owner;
    this.repo = repo;
  }

  static fromToken(
    fullName: string,
    token: string,
    opts: { fetch?: typeof fetch; baseUrl?: string } = {},
  ): GitHubForge {
    return new GitHubForge(
      fullName,
      new Octokit({
        auth: token,
        userAgent: "codeplant",
        ...(opts.baseUrl ? { baseUrl: opts.baseUrl } : {}),
        ...(opts.fetch ? { request: { fetch: opts.fetch } } : {}),
      }),
    );
  }

  ticketRef(number: number): string {
    return `github:${this.owner}/${this.repo}#${number}`;
  }

  private get repoParams() {
    return { owner: this.owner, repo: this.repo };
  }

  async findTriggeredTickets(label: string): Promise<TriggeredTicket[]> {
    const issues = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      ...this.repoParams,
      labels: label,
      state: "open",
      per_page: 100,
    });
    const out: TriggeredTicket[] = [];
    for (const issue of issues) {
      if (issue.pull_request) continue;
      const events = await this.octokit.paginate(this.octokit.rest.issues.listEvents, {
        ...this.repoParams,
        issue_number: issue.number,
        per_page: 100,
      });
      const labeled = events
        .filter((e) => e.event === "labeled" && (e as { label?: { name?: string } }).label?.name === label)
        .pop();
      out.push({
        number: issue.number,
        triggeredBy: labeled?.actor?.login ?? null,
        triggeredAt: labeled?.created_at ?? null,
        ...(isOn("ticket_priority") ? { labels: labelNames(issue.labels) } : {}),
      });
    }
    return out;
  }

  async listBacklog(label: string): Promise<BacklogTicket[]> {
    requireProductionPlanFlag("listBacklog");
    const issues = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      ...this.repoParams,
      state: "open",
      per_page: 100,
    });
    return issues
      .filter((issue) => !issue.pull_request && !labelNames(issue.labels).includes(label))
      .map((issue) => ({ number: issue.number, title: issue.title, url: issue.html_url }));
  }

  async getTicket(number: number): Promise<Ticket> {
    const { data } = await this.octokit.rest.issues.get({ ...this.repoParams, issue_number: number });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      author: data.user?.login ?? "",
      url: data.html_url,
      labels: labelNames(data.labels),
    };
  }

  async listComments(number: number, afterId: number): Promise<Comment[]> {
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      ...this.repoParams,
      issue_number: number,
      per_page: 100,
    });
    return comments
      .filter((c) => c.id > afterId)
      .sort((a, b) => a.id - b.id)
      .map((c) => ({ id: c.id, author: c.user?.login ?? "", body: c.body ?? "", createdAt: c.created_at }));
  }

  async postComment(number: number, body: string): Promise<number> {
    const { data } = await this.octokit.rest.issues.createComment({ ...this.repoParams, issue_number: number, body });
    return data.id;
  }

  async closeTicket(number: number): Promise<void> {
    await this.octokit.rest.issues.update({ ...this.repoParams, issue_number: number, state: "closed" });
  }

  async createTicket(input: { title: string; body: string; labels: string[] }): Promise<Ticket> {
    requireSubIssuesFlag("createTicket");
    const { data } = await this.octokit.rest.issues.create({ ...this.repoParams, title: input.title, body: input.body, labels: input.labels });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      author: data.user?.login ?? "",
      url: data.html_url,
      labels: labelNames(data.labels),
    };
  }

  /** The sub-issues API takes the child's internal id, not its number, so read the id first. */
  async linkSubIssue(parent: number, child: number): Promise<void> {
    requireSubIssuesFlag("linkSubIssue");
    const { data } = await this.octokit.rest.issues.get({ ...this.repoParams, issue_number: child });
    await this.octokit.request("POST /repos/{owner}/{repo}/issues/{issue_number}/sub_issues", {
      ...this.repoParams,
      issue_number: parent,
      sub_issue_id: data.id,
    });
  }

  async closeTicketNotPlanned(number: number): Promise<void> {
    requireSubIssuesFlag("closeTicketNotPlanned");
    await this.octokit.rest.issues.update({ ...this.repoParams, issue_number: number, state: "closed", state_reason: "not_planned" });
  }

  async openChangeRequest(input: { head: string; base: string; title: string; body: string }): Promise<ChangeRequest> {
    const { data } = await this.octokit.rest.pulls.create({ ...this.repoParams, ...input });
    return { number: data.number, url: data.html_url };
  }

  async getChangeRequest(number: number): Promise<ChangeRequestInfo> {
    const { data } = await this.octokit.rest.pulls.get({ ...this.repoParams, pull_number: number });
    return {
      number: data.number,
      url: data.html_url,
      state: data.merged || data.merged_at ? "merged" : data.state === "open" ? "open" : "closed",
      headSha: data.head.sha,
      headRef: data.head.ref,
      baseRef: data.base.ref,
      author: data.user?.login ?? "",
      title: data.title,
    };
  }

  async updateChangeRequestBody(number: number, body: string): Promise<void> {
    await this.octokit.rest.pulls.update({ ...this.repoParams, pull_number: number, body });
  }

  /** PR conversation comments are issue comments on the PR's number. */
  listChangeRequestComments(number: number, afterId: number): Promise<Comment[]> {
    return this.listComments(number, afterId);
  }

  postChangeRequestComment(number: number, body: string): Promise<number> {
    return this.postComment(number, body);
  }

  async mergeChangeRequest(
    number: number,
    opts: MergeOptions,
  ): Promise<MergeResult> {
    const commit =
      opts.method === "squash" && opts.commit ? { commit_title: `${opts.commit.title} (#${number})`, commit_message: opts.commit.body } : {};
    try {
      const { data } = await this.octokit.rest.pulls.merge({
        ...this.repoParams,
        pull_number: number,
        sha: opts.expectedHeadSha,
        merge_method: opts.method,
        ...commit,
      });
      return data.merged ? { merged: true, sha: data.sha } : { merged: false, message: data.message };
    } catch (err) {
      const status = httpStatus(err);
      // 405: not mergeable (checks, conflicts, branch protection); 409: head moved since expectedHeadSha.
      if (status === 405 || status === 409) {
        return { merged: false, message: err instanceof Error ? err.message : String(err) };
      }
      throw err;
    }
  }

  async changeRequestsForCommit(sha: string): Promise<number[]> {
    const pulls = await this.octokit.paginate(this.octokit.rest.repos.listPullRequestsAssociatedWithCommit, {
      ...this.repoParams,
      commit_sha: sha,
      per_page: 100,
    });
    return pulls.map((p) => p.number);
  }

  async listMergedChangeRequests(since: Date): Promise<MergedChangeRequest[]> {
    const pulls = await this.octokit.paginate(
      this.octokit.rest.pulls.list,
      { ...this.repoParams, state: "closed", sort: "updated", direction: "desc", per_page: 100 },
      (response, done) => {
        const last = response.data[response.data.length - 1];
        if (last && new Date(last.updated_at) < since) done();
        return response.data;
      },
    );
    return pulls
      .filter((p) => p.merged_at && new Date(p.merged_at) >= since)
      .map((p) => ({
        number: p.number,
        title: p.title,
        body: p.body ?? "",
        author: p.user?.login ?? "",
        mergedAt: p.merged_at!,
        headRef: p.head.ref,
        mergeSha: p.merge_commit_sha ?? null,
      }));
  }

  /** Issues and PRs share the issue-label API on GitHub. */
  async addLabels(target: LabelTarget, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    await this.octokit.rest.issues.addLabels({ ...this.repoParams, issue_number: target.number, labels });
  }

  async removeLabel(target: LabelTarget, label: string): Promise<void> {
    try {
      await this.octokit.rest.issues.removeLabel({ ...this.repoParams, issue_number: target.number, name: label });
    } catch (err) {
      if (httpStatus(err) === 404) return;
      throw err;
    }
  }

  async checkRepoAccess(): Promise<RepoAccess> {
    try {
      await this.octokit.rest.repos.get(this.repoParams);
      return { status: "ok" };
    } catch (err) {
      const status = httpStatus(err);
      const message = err instanceof Error ? err.message : String(err);
      if (status === 401) return { status: "bad_token", message };
      // GitHub answers 404 (and sometimes 403) for a repo the token cannot see.
      if (status === 404 || status === 403) return { status: "no_repo", message };
      throw err;
    }
  }

  async labelExists(name: string): Promise<boolean> {
    try {
      await this.octokit.rest.issues.getLabel({ ...this.repoParams, name });
      return true;
    } catch (err) {
      if (httpStatus(err) === 404) return false;
      throw err;
    }
  }

  async currentUser(): Promise<string> {
    const { data } = await this.octokit.rest.users.getAuthenticated();
    return data.login;
  }

  async createLabel(name: string, opts: { color: string; description: string }): Promise<void> {
    await this.octokit.rest.issues.createLabel({ ...this.repoParams, name, color: opts.color, description: opts.description });
  }
}

function requireProductionPlanFlag(method: string): void {
  if (!isOn("production_plan")) throw new Error(`GitHubForge.${method} needs the production_plan feature flag`);
}

function requireSubIssuesFlag(method: string): void {
  if (!isOn("sub_issues")) throw new Error(`GitHubForge.${method} needs the sub_issues feature flag`);
}

/** GitHub gives labels as strings or as objects with a name. */
function labelNames(labels: ReadonlyArray<string | { name?: string | null }> | undefined): string[] {
  return (labels ?? []).map((l) => (typeof l === "string" ? l : (l.name ?? ""))).filter((l) => l !== "");
}
