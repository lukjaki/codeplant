import { execFileSync } from "node:child_process";
import { Octokit } from "@octokit/rest";
import type { ChangeRequest, Comment, Forge, MergedChangeRequest, Ticket, TriggeredTicket } from "./types.js";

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

export class GitHubForge implements Forge {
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

  static fromToken(fullName: string, token: string): GitHubForge {
    return new GitHubForge(fullName, new Octokit({ auth: token, userAgent: "codeplant" }));
  }

  ticketRef(number: number): string {
    return `github:${this.owner}/${this.repo}#${number}`;
  }

  async findTriggeredTickets(label: string): Promise<TriggeredTicket[]> {
    const issues = await this.octokit.paginate(this.octokit.rest.issues.listForRepo, {
      owner: this.owner,
      repo: this.repo,
      labels: label,
      state: "open",
      per_page: 100,
    });
    const out: TriggeredTicket[] = [];
    for (const issue of issues) {
      if (issue.pull_request) continue;
      const events = await this.octokit.paginate(this.octokit.rest.issues.listEvents, {
        owner: this.owner,
        repo: this.repo,
        issue_number: issue.number,
        per_page: 100,
      });
      const labeled = events
        .filter((e) => e.event === "labeled" && (e as { label?: { name?: string } }).label?.name === label)
        .pop();
      out.push({ number: issue.number, triggeredBy: labeled?.actor?.login ?? null });
    }
    return out;
  }

  async getTicket(number: number): Promise<Ticket> {
    const { data } = await this.octokit.rest.issues.get({ owner: this.owner, repo: this.repo, issue_number: number });
    return {
      number: data.number,
      title: data.title,
      body: data.body ?? "",
      author: data.user?.login ?? "",
      url: data.html_url,
    };
  }

  async listComments(number: number, afterId: number): Promise<Comment[]> {
    const comments = await this.octokit.paginate(this.octokit.rest.issues.listComments, {
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
      per_page: 100,
    });
    return comments
      .filter((c) => c.id > afterId)
      .sort((a, b) => a.id - b.id)
      .map((c) => ({ id: c.id, author: c.user?.login ?? "", body: c.body ?? "", createdAt: c.created_at }));
  }

  async postComment(number: number, body: string): Promise<number> {
    const { data } = await this.octokit.rest.issues.createComment({
      owner: this.owner,
      repo: this.repo,
      issue_number: number,
      body,
    });
    return data.id;
  }

  async openChangeRequest(input: { head: string; base: string; title: string; body: string }): Promise<ChangeRequest> {
    const { data } = await this.octokit.rest.pulls.create({ owner: this.owner, repo: this.repo, ...input });
    return { number: data.number, url: data.html_url };
  }

  async listMergedChangeRequests(since: Date): Promise<MergedChangeRequest[]> {
    const pulls = await this.octokit.paginate(
      this.octokit.rest.pulls.list,
      { owner: this.owner, repo: this.repo, state: "closed", sort: "updated", direction: "desc", per_page: 100 },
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
      }));
  }
}
