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

/** Error from a GitLab API call; carries the HTTP status. */
export class GitLabApiError extends Error {
  constructor(
    readonly status: number,
    readonly method: string,
    readonly path: string,
    readonly bodyExcerpt: string,
  ) {
    super(`GitLab ${method} ${path} failed with ${status}: ${bodyExcerpt}`);
    this.name = "GitLabApiError";
  }
}

interface GLUser {
  username: string;
}

interface GLIssue {
  iid: number;
  title: string;
  description: string | null;
  author: GLUser | null;
  web_url: string;
  labels: string[];
}

interface GLNote {
  id: number;
  body: string;
  author: GLUser | null;
  created_at: string;
  system: boolean;
}

interface GLMergeRequest {
  iid: number;
  title: string;
  description: string | null;
  web_url: string;
  state: "opened" | "closed" | "locked" | "merged";
  sha: string;
  source_branch: string;
  target_branch: string;
  author: GLUser | null;
  merged_at: string | null;
  merge_commit_sha: string | null;
  squash_commit_sha: string | null;
}

interface GLLabelEvent {
  id: number;
  user: GLUser | null;
  created_at: string;
  action: "add" | "remove";
  label: { name: string } | null;
}

type Query = Record<string, string | number | boolean | undefined>;

export interface GitLabForgeOptions {
  /** Instance root, e.g. https://gitlab.com or https://gitlab.example.com (no /api/v4). */
  baseUrl: string;
  /** Full project path, e.g. "group/sub/repo". */
  project: string;
  token: string;
  fetch?: typeof fetch;
}

export class GitLabForge implements Forge {
  readonly kind = "gitlab" as const;
  private readonly api: string;
  private readonly project: string;
  private readonly token: string;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: GitLabForgeOptions) {
    if (!opts.project.includes("/")) throw new Error(`invalid GitLab project "${opts.project}"`);
    this.api = `${opts.baseUrl.replace(/\/+$/, "")}/api/v4`;
    this.project = opts.project;
    this.token = opts.token;
    this.fetchImpl = opts.fetch ?? globalThis.fetch;
  }

  ticketRef(number: number): string {
    return `gitlab:${this.project}#${number}`;
  }

  // ---- HTTP plumbing ----

  private projectPath(suffix: string): string {
    return `/projects/${encodeURIComponent(this.project)}${suffix}`;
  }

  private async send(method: string, path: string, query: Query = {}, body?: unknown): Promise<Response> {
    const url = new URL(this.api + path);
    for (const [k, v] of Object.entries(query)) if (v !== undefined) url.searchParams.set(k, String(v));
    const headers: Record<string, string> = { "PRIVATE-TOKEN": this.token, accept: "application/json" };
    if (body !== undefined) headers["content-type"] = "application/json";
    const res = await this.fetchImpl(url.toString(), {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => "");
      throw new GitLabApiError(res.status, method, path, text.slice(0, 200));
    }
    return res;
  }

  private async json<T>(method: string, path: string, query: Query = {}, body?: unknown): Promise<T> {
    const res = await this.send(method, path, query, body);
    return (await res.json()) as T;
  }

  /** Follows `x-next-page` until it is empty. */
  private async paginate<T>(path: string, query: Query = {}): Promise<T[]> {
    const out: T[] = [];
    let page: string | undefined = "1";
    while (page) {
      const res = await this.send("GET", path, { ...query, per_page: 100, page });
      out.push(...((await res.json()) as T[]));
      const next = res.headers.get("x-next-page");
      page = next && next.trim() !== "" ? next.trim() : undefined;
    }
    return out;
  }

  private static comment(n: GLNote): Comment {
    return { id: n.id, author: n.author?.username ?? "", body: n.body, createdAt: n.created_at };
  }

  private async notes(kind: "issues" | "merge_requests", iid: number, afterId: number): Promise<Comment[]> {
    const notes = await this.paginate<GLNote>(this.projectPath(`/${kind}/${iid}/notes`), {
      sort: "asc",
      order_by: "created_at",
    });
    return notes
      .filter((n) => !n.system && n.id > afterId)
      .sort((a, b) => a.id - b.id)
      .map(GitLabForge.comment);
  }

  private async postNote(kind: "issues" | "merge_requests", iid: number, body: string): Promise<number> {
    const note = await this.json<GLNote>("POST", this.projectPath(`/${kind}/${iid}/notes`), {}, { body });
    return note.id;
  }

  // ---- tickets ----

  async findTriggeredTickets(label: string): Promise<TriggeredTicket[]> {
    const issues = await this.paginate<GLIssue>(this.projectPath("/issues"), { labels: label, state: "opened" });
    const out: TriggeredTicket[] = [];
    for (const issue of issues) {
      const events = await this.paginate<GLLabelEvent>(this.projectPath(`/issues/${issue.iid}/resource_label_events`));
      const added = events.filter((e) => e.action === "add" && e.label?.name === label).pop();
      out.push({
        number: issue.iid,
        triggeredBy: added?.user?.username ?? null,
        triggeredAt: added?.created_at ?? null,
        ...(isOn("ticket_priority") ? { labels: [...(issue.labels ?? [])] } : {}),
      });
    }
    return out;
  }

  async listBacklog(label: string): Promise<BacklogTicket[]> {
    requireProductionPlanFlag("listBacklog");
    const issues = await this.paginate<GLIssue>(this.projectPath("/issues"), { state: "opened", "not[labels]": label });
    return issues
      .filter((issue) => !(issue.labels ?? []).includes(label))
      .map((issue) => ({ number: issue.iid, title: issue.title, url: issue.web_url }));
  }

  async getTicket(number: number): Promise<Ticket> {
    const i = await this.json<GLIssue>("GET", this.projectPath(`/issues/${number}`));
    return {
      number: i.iid,
      title: i.title,
      body: i.description ?? "",
      author: i.author?.username ?? "",
      url: i.web_url,
      labels: i.labels,
    };
  }

  listComments(ticket: number, afterId: number): Promise<Comment[]> {
    return this.notes("issues", ticket, afterId);
  }

  postComment(ticket: number, body: string): Promise<number> {
    return this.postNote("issues", ticket, body);
  }

  async closeTicket(number: number): Promise<void> {
    await this.send("PUT", this.projectPath(`/issues/${number}`), {}, { state_event: "close" });
  }

  async createTicket(input: { title: string; body: string; labels: string[] }): Promise<Ticket> {
    requireSubIssuesFlag("createTicket");
    const i = await this.json<GLIssue>(
      "POST",
      this.projectPath("/issues"),
      {},
      { title: input.title, description: input.body, labels: input.labels.join(",") },
    );
    return {
      number: i.iid,
      title: i.title,
      body: i.description ?? "",
      author: i.author?.username ?? "",
      url: i.web_url,
      labels: i.labels,
    };
  }

  /** A related-issue link; works on every GitLab tier and does not edit the parent. */
  async linkSubIssue(parent: number, child: number): Promise<void> {
    requireSubIssuesFlag("linkSubIssue");
    await this.send(
      "POST",
      this.projectPath(`/issues/${parent}/links`),
      {},
      { target_project_id: this.project, target_issue_iid: child, link_type: "relates_to" },
    );
  }

  /** GitLab has no "not planned" close reason, so this is a plain close. */
  async closeTicketNotPlanned(number: number): Promise<void> {
    requireSubIssuesFlag("closeTicketNotPlanned");
    await this.send("PUT", this.projectPath(`/issues/${number}`), {}, { state_event: "close" });
  }

  // ---- merge requests ----

  async openChangeRequest(input: { head: string; base: string; title: string; body: string }): Promise<ChangeRequest> {
    const mr = await this.json<GLMergeRequest>(
      "POST",
      this.projectPath("/merge_requests"),
      {},
      { source_branch: input.head, target_branch: input.base, title: input.title, description: input.body },
    );
    return { number: mr.iid, url: mr.web_url };
  }

  async getChangeRequest(number: number): Promise<ChangeRequestInfo> {
    const mr = await this.json<GLMergeRequest>("GET", this.projectPath(`/merge_requests/${number}`));
    return {
      number: mr.iid,
      url: mr.web_url,
      state: mr.state === "merged" ? "merged" : mr.state === "opened" ? "open" : "closed",
      headSha: mr.sha,
      headRef: mr.source_branch,
      baseRef: mr.target_branch,
      author: mr.author?.username ?? "",
      title: mr.title,
    };
  }

  async updateChangeRequestBody(number: number, body: string): Promise<void> {
    await this.send("PUT", this.projectPath(`/merge_requests/${number}`), {}, { description: body });
  }

  listChangeRequestComments(number: number, afterId: number): Promise<Comment[]> {
    return this.notes("merge_requests", number, afterId);
  }

  postChangeRequestComment(number: number, body: string): Promise<number> {
    return this.postNote("merge_requests", number, body);
  }

  /**
   * GitLab has no per-request rebase method: "rebase" and "merge" both use the project's
   * configured merge method; "squash" sets `squash: true`.
   */
  async mergeChangeRequest(
    number: number,
    opts: MergeOptions,
  ): Promise<MergeResult> {
    const squash = opts.method === "squash";
    const commit = squash && opts.commit ? { squash_commit_message: `${opts.commit.title} (!${number})\n\n${opts.commit.body}` } : {};
    try {
      const mr = await this.json<GLMergeRequest>(
        "PUT",
        this.projectPath(`/merge_requests/${number}/merge`),
        {},
        { sha: opts.expectedHeadSha, should_remove_source_branch: false, squash, ...commit },
      );
      if (mr.state !== "merged") return { merged: false, message: `merge request is ${mr.state}` };
      const sha = mr.merge_commit_sha ?? mr.squash_commit_sha ?? undefined;
      return sha ? { merged: true, sha } : { merged: true };
    } catch (err) {
      if (err instanceof GitLabApiError && [405, 406, 409, 422].includes(err.status)) {
        return { merged: false, message: err.message };
      }
      throw err;
    }
  }

  async changeRequestsForCommit(sha: string): Promise<number[]> {
    const mrs = await this.paginate<GLMergeRequest>(
      this.projectPath(`/repository/commits/${encodeURIComponent(sha)}/merge_requests`),
    );
    return mrs.map((m) => m.iid);
  }

  async listMergedChangeRequests(since: Date): Promise<MergedChangeRequest[]> {
    const mrs = await this.paginate<GLMergeRequest>(this.projectPath("/merge_requests"), {
      state: "merged",
      updated_after: since.toISOString(),
      order_by: "updated_at",
      sort: "desc",
    });
    return mrs
      .filter((m) => m.merged_at && new Date(m.merged_at) >= since)
      .map((m) => ({
        number: m.iid,
        title: m.title,
        body: m.description ?? "",
        author: m.author?.username ?? "",
        mergedAt: m.merged_at!,
        headRef: m.source_branch,
        mergeSha: m.merge_commit_sha ?? m.squash_commit_sha ?? null,
      }));
  }

  // ---- labels ----

  private labelPath(target: LabelTarget): string {
    return this.projectPath(`/${target.kind === "ticket" ? "issues" : "merge_requests"}/${target.number}`);
  }

  async addLabels(target: LabelTarget, labels: string[]): Promise<void> {
    if (labels.length === 0) return;
    await this.send("PUT", this.labelPath(target), {}, { add_labels: labels.join(",") });
  }

  async removeLabel(target: LabelTarget, label: string): Promise<void> {
    try {
      await this.send("PUT", this.labelPath(target), {}, { remove_labels: label });
    } catch (err) {
      if (err instanceof GitLabApiError && err.status === 404) return;
      throw err;
    }
  }

  // ---- access checks ----

  async checkRepoAccess(): Promise<RepoAccess> {
    try {
      await this.send("GET", this.projectPath(""));
      return { status: "ok" };
    } catch (err) {
      if (err instanceof GitLabApiError && err.status === 401) return { status: "bad_token", message: err.message };
      if (err instanceof GitLabApiError && (err.status === 404 || err.status === 403)) return { status: "no_repo", message: err.message };
      throw err;
    }
  }

  async labelExists(name: string): Promise<boolean> {
    try {
      await this.send("GET", this.projectPath(`/labels/${encodeURIComponent(name)}`));
      return true;
    } catch (err) {
      if (err instanceof GitLabApiError && err.status === 404) return false;
      throw err;
    }
  }

  // ---- setup ----

  async currentUser(): Promise<string> {
    const user = await this.json<GLUser>("GET", "/user");
    return user.username;
  }

  async createLabel(name: string, opts: { color: string; description: string }): Promise<void> {
    await this.send("POST", this.projectPath("/labels"), {}, { name, color: `#${opts.color}`, description: opts.description });
  }
}

function requireProductionPlanFlag(method: string): void {
  if (!isOn("production_plan")) throw new Error(`GitLabForge.${method} needs the production_plan feature flag`);
}

function requireSubIssuesFlag(method: string): void {
  if (!isOn("sub_issues")) throw new Error(`GitLabForge.${method} needs the sub_issues feature flag`);
}
