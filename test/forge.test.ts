import { createHmac } from "node:crypto";
import { describe, expect, it } from "vitest";
import { setFlag } from "../src/flags.js";
import { GitHubForge } from "../src/forge/github.js";
import { ticketUrl } from "../src/forge/urls.js";
import { GitLabApiError, GitLabForge } from "../src/forge/gitlab.js";
import { GitHubWebhookParser, GitLabWebhookParser, webhookParser } from "../src/forge/webhooks.js";
import { FakeForge } from "./helpers.js";

// ---- tiny fetch router fake ----

interface Call {
  method: string;
  url: URL;
  headers: Record<string, string>;
  body: any;
}

type Reply = { status?: number; body?: unknown; headers?: Record<string, string> };
type Handler = (call: Call) => Reply;

function fakeFetch(routes: Record<string, Handler | Reply>) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    const headers: Record<string, string> = {};
    new Headers(init?.headers).forEach((v, k) => (headers[k] = v));
    const raw = typeof init?.body === "string" ? init.body : undefined;
    const call: Call = { method, url, headers, body: raw ? JSON.parse(raw) : undefined };
    calls.push(call);
    // Route key: "METHOD /path" on the raw (still-encoded) pathname.
    const key = `${method} ${url.pathname}`;
    const route = routes[key];
    if (!route) return new Response(JSON.stringify({ message: `no route for ${key}` }), { status: 599 });
    const reply = typeof route === "function" ? route(call) : route;
    const status = reply.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(reply.body ?? {}), {
      status,
      headers: { "content-type": "application/json", ...(reply.headers ?? {}) },
    });
  };
  return { fetch: impl as typeof fetch, calls };
}

// ---- GitLab ----

const GL = "/api/v4/projects/group%2Fsub%2Frepo";

function gitlab(routes: Record<string, Handler | Reply>) {
  const f = fakeFetch(routes);
  const forge = new GitLabForge({ baseUrl: "https://gitlab.example.com/", project: "group/sub/repo", token: "glpat-x", fetch: f.fetch });
  return { forge, calls: f.calls };
}

const mr = (over: Record<string, unknown> = {}) => ({
  id: 9001,
  iid: 7,
  title: "Add multiply",
  description: "Closes #3",
  web_url: "https://gitlab.example.com/group/sub/repo/-/merge_requests/7",
  state: "opened",
  sha: "abc123",
  source_branch: "codeplant/3-multiply",
  target_branch: "main",
  author: { id: 1, username: "codeplant-bot", name: "codeplant" },
  merged_at: null,
  merge_commit_sha: null,
  squash_commit_sha: null,
  ...over,
});

describe("GitLabForge", () => {
  it("AC-4 findTriggeredTickets returns the ticket labels from the list response (GitHub)", async () => {
    setFlag("ticket_priority", true);
    const { forge, calls } = github({
      [`GET ${GH}/issues`]: { body: [{ number: 3, labels: ["codeplant", { name: "codeplant:p0" }, { name: null }] }, { number: 5, pull_request: {}, labels: [] }] },
      [`GET ${GH}/issues/3/events`]: { body: [{ event: "labeled", label: { name: "codeplant" }, actor: { login: "alice" }, created_at: "2026-12-01T00:00:00Z" }] },
    });
    expect(await forge.findTriggeredTickets("codeplant")).toEqual([
      { number: 3, triggeredBy: "alice", triggeredAt: "2026-12-01T00:00:00Z", labels: ["codeplant", "codeplant:p0"] },
    ]);
    expect(calls.map((c) => c.url.pathname)).toEqual([`${GH}/issues`, `${GH}/issues/3/events`]);
  });

  it("findTriggeredTickets has no labels with ticket_priority off (GitHub)", async () => {
    const { forge } = github({
      [`GET ${GH}/issues`]: { body: [{ number: 3, labels: ["codeplant:p0"] }] },
      [`GET ${GH}/issues/3/events`]: { body: [] },
    });
    expect(await forge.findTriggeredTickets("codeplant")).toEqual([{ number: 3, triggeredBy: null, triggeredAt: null }]);
  });

  it("AC-18 checkRepoAccess maps 200, 401 and 404 to ok, bad_token and no_repo", async () => {
    expect(await gitlab({ [`GET ${GL}`]: { body: { id: 1 } } }).forge.checkRepoAccess()).toEqual({ status: "ok" });
    expect((await gitlab({ [`GET ${GL}`]: { status: 401, body: {} } }).forge.checkRepoAccess()).status).toBe("bad_token");
    expect((await gitlab({ [`GET ${GL}`]: { status: 404, body: {} } }).forge.checkRepoAccess()).status).toBe("no_repo");
  });

  it("AC-18 labelExists returns true for a known label and false for a 404", async () => {
    const { forge, calls } = gitlab({ [`GET ${GL}/labels/codeplant`]: { body: { name: "codeplant" } } });
    expect(await forge.labelExists("codeplant")).toBe(true);
    expect(calls[0]!.headers["private-token"]).toBe("glpat-x");
    expect(await gitlab({ [`GET ${GL}/labels/codeplant`]: { status: 404, body: {} } }).forge.labelExists("codeplant")).toBe(false);
  });

  it("AC-17 GitLab currentUser calls GET /api/v4/user and returns the username", async () => {
    const { forge, calls } = gitlab({ "GET /api/v4/user": { body: { id: 1, username: "alice" } } });
    expect(await forge.currentUser()).toBe("alice");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.headers["private-token"]).toBe("glpat-x");
  });

  it("AC-17 GitLab createLabel posts name, #color and description to /projects/group%2Fsub%2Frepo/labels", async () => {
    const { forge, calls } = gitlab({ [`POST ${GL}/labels`]: { status: 201, body: { id: 5, name: "codeplant" } } });
    await forge.createLabel("codeplant", { color: "0e8a16", description: "Start codeplant on this ticket" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ name: "codeplant", color: "#0e8a16", description: "Start codeplant on this ticket" });
  });

  it("AC-20 GitLab createTicket creates a normal issue and links it to the parent as a related issue without editing the parent", async () => {
    setFlag("sub_issues", true);
    const { forge, calls } = gitlab({
      [`POST ${GL}/issues`]: {
        status: 201,
        body: {
          id: 7001,
          iid: 41,
          project_id: 77,
          title: "Part 1",
          description: "AC-1",
          author: { username: "codeplant-bot" },
          web_url: "https://gitlab.example.com/group/sub/repo/-/issues/41",
          labels: ["codeplant", "codeplant:planning"],
        },
      },
      [`POST ${GL}/issues/38/links`]: { status: 201, body: {} },
      [`PUT ${GL}/issues/41`]: { body: { iid: 41, state: "closed" } },
    });
    const ticket = await forge.createTicket({ title: "Part 1", body: "AC-1", labels: ["codeplant", "codeplant:planning"] });
    expect(ticket).toEqual({
      number: 41,
      title: "Part 1",
      body: "AC-1",
      author: "codeplant-bot",
      url: "https://gitlab.example.com/group/sub/repo/-/issues/41",
      labels: ["codeplant", "codeplant:planning"],
    });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.body).toEqual({ title: "Part 1", description: "AC-1", labels: "codeplant,codeplant:planning" });

    await forge.linkSubIssue(38, 41);
    expect(calls[1]!.method).toBe("POST");
    expect(calls[1]!.url.pathname).toBe(`${GL}/issues/38/links`);
    expect(calls[1]!.body).toEqual({ target_project_id: "group/sub/repo", target_issue_iid: 41, link_type: "relates_to" });

    await forge.closeTicketNotPlanned(41);
    expect(calls[2]!.method).toBe("PUT");
    expect(calls[2]!.url.pathname).toBe(`${GL}/issues/41`);
    expect(calls[2]!.body).toEqual({ state_event: "close" });

    expect(calls).toHaveLength(3);
    expect(calls.filter((c) => c.url.pathname === `${GL}/issues/38` && c.method !== "GET")).toHaveLength(0);
  });

  it("createTicket, linkSubIssue and closeTicketNotPlanned refuse to run while sub_issues is off (GitLab)", async () => {
    const { forge, calls } = gitlab({});
    await expect(forge.createTicket({ title: "t", body: "b", labels: [] })).rejects.toThrow(/sub_issues/);
    await expect(forge.linkSubIssue(38, 41)).rejects.toThrow(/sub_issues/);
    await expect(forge.closeTicketNotPlanned(41)).rejects.toThrow(/sub_issues/);
    expect(calls).toHaveLength(0);
  });

  it("builds refs, sends PRIVATE-TOKEN and URL-encodes the project path", async () => {
    const { forge, calls } = gitlab({
      [`GET ${GL}/issues/3`]: {
        body: {
          id: 555,
          iid: 3,
          title: "Multiply",
          description: null,
          author: { username: "alice" },
          web_url: "https://gitlab.example.com/group/sub/repo/-/issues/3",
          labels: ["codeplant", "feature"],
          state: "opened",
        },
      },
    });
    expect(forge.kind).toBe("gitlab");
    expect(forge.ticketRef(3)).toBe("gitlab:group/sub/repo#3");
    const t = await forge.getTicket(3);
    expect(t).toEqual({
      number: 3,
      title: "Multiply",
      body: "",
      author: "alice",
      url: "https://gitlab.example.com/group/sub/repo/-/issues/3",
      labels: ["codeplant", "feature"],
    });
    expect(calls[0]!.headers["private-token"]).toBe("glpat-x");
    expect(calls[0]!.url.href).toBe("https://gitlab.example.com/api/v4/projects/group%2Fsub%2Frepo/issues/3");
  });

  it("paginates via x-next-page and filters system notes", async () => {
    const note = (id: number, system = false) => ({
      id,
      body: system ? "added ~codeplant label" : `reply ${id}`,
      author: { username: system ? "alice" : "bob" },
      created_at: `2026-12-0${id % 9}T10:00:00.000Z`,
      system,
      noteable_type: "Issue",
    });
    const { forge, calls } = gitlab({
      [`GET ${GL}/issues/3/notes`]: (c) => {
        const page = c.url.searchParams.get("page");
        if (page === "1") return { body: [note(10), note(11, true)], headers: { "x-next-page": "2", "x-page": "1" } };
        if (page === "2") return { body: [note(13), note(12)], headers: { "x-next-page": "", "x-page": "2" } };
        return { status: 500 };
      },
    });
    const comments = await forge.listComments(3, 10);
    expect(comments.map((c) => c.id)).toEqual([12, 13]);
    expect(comments[0]).toMatchObject({ author: "bob", body: "reply 12" });
    expect(calls).toHaveLength(2);
    expect(calls[0]!.url.searchParams.get("per_page")).toBe("100");
  });

  it("finds triggered tickets and who added the label (last add event)", async () => {
    const ev = (id: number, action: "add" | "remove", label: string, user: string) => ({
      id,
      user: { username: user },
      created_at: "2026-12-01T00:00:00Z",
      resource_type: "Issue",
      resource_id: 555,
      label: { id: 1, name: label },
      action,
    });
    const { forge, calls } = gitlab({
      [`GET ${GL}/issues`]: { body: [{ iid: 3 }, { iid: 4 }] },
      [`GET ${GL}/issues/3/resource_label_events`]: {
        body: [
          ev(1, "add", "codeplant", "mallory"),
          ev(2, "remove", "codeplant", "alice"),
          ev(3, "add", "bug", "mallory"),
          ev(4, "add", "codeplant", "alice"),
        ],
      },
      [`GET ${GL}/issues/4/resource_label_events`]: { body: [ev(5, "add", "bug", "bob")] },
    });
    expect(await forge.findTriggeredTickets("codeplant")).toEqual([
      { number: 3, triggeredBy: "alice", triggeredAt: "2026-12-01T00:00:00Z" },
      { number: 4, triggeredBy: null, triggeredAt: null },
    ]);
    expect(calls[0]!.url.searchParams.get("labels")).toBe("codeplant");
    expect(calls[0]!.url.searchParams.get("state")).toBe("opened");
  });

  it("AC-4 findTriggeredTickets returns the ticket labels from the list response (GitLab)", async () => {
    setFlag("ticket_priority", true);
    const { forge, calls } = gitlab({
      [`GET ${GL}/issues`]: { body: [{ iid: 3, labels: ["codeplant", "codeplant:p0"] }, { iid: 4 }] },
      [`GET ${GL}/issues/3/resource_label_events`]: { body: [] },
      [`GET ${GL}/issues/4/resource_label_events`]: { body: [] },
    });
    expect(await forge.findTriggeredTickets("codeplant")).toEqual([
      { number: 3, triggeredBy: null, triggeredAt: null, labels: ["codeplant", "codeplant:p0"] },
      { number: 4, triggeredBy: null, triggeredAt: null, labels: [] },
    ]);
    expect(calls.map((c) => c.url.pathname)).toEqual([`${GL}/issues`, `${GL}/issues/3/resource_label_events`, `${GL}/issues/4/resource_label_events`]);
  });

  it("maps merge requests", async () => {
    const { forge, calls } = gitlab({
      [`GET ${GL}/merge_requests/7`]: { body: mr() },
      [`GET ${GL}/merge_requests/8`]: { body: mr({ iid: 8, state: "merged" }) },
      [`GET ${GL}/merge_requests/9`]: { body: mr({ iid: 9, state: "locked" }) },
      [`POST ${GL}/merge_requests`]: { status: 201, body: mr() },
      [`PUT ${GL}/merge_requests/7`]: { body: mr() },
    });
    expect(await forge.getChangeRequest(7)).toEqual({
      number: 7,
      url: "https://gitlab.example.com/group/sub/repo/-/merge_requests/7",
      state: "open",
      headSha: "abc123",
      headRef: "codeplant/3-multiply",
      baseRef: "main",
      author: "codeplant-bot",
      title: "Add multiply",
    });
    expect((await forge.getChangeRequest(8)).state).toBe("merged");
    expect((await forge.getChangeRequest(9)).state).toBe("closed");

    const cr = await forge.openChangeRequest({ head: "codeplant/3-multiply", base: "main", title: "Add multiply", body: "b" });
    expect(cr).toEqual({ number: 7, url: "https://gitlab.example.com/group/sub/repo/-/merge_requests/7" });
    expect(calls.at(-1)!.body).toEqual({ source_branch: "codeplant/3-multiply", target_branch: "main", title: "Add multiply", description: "b" });

    await forge.updateChangeRequestBody(7, "new body");
    expect(calls.at(-1)!.body).toEqual({ description: "new body" });
  });

  it("merges with sha guard and maps failures", async () => {
    let status = 200;
    const { forge, calls } = gitlab({
      [`PUT ${GL}/merge_requests/7/merge`]: () =>
        status === 200
          ? { body: mr({ state: "merged", squash_commit_sha: "sq1", merge_commit_sha: null }) }
          : { status, body: { message: "SHA does not match HEAD of source branch" } },
    });
    expect(await forge.mergeChangeRequest(7, { expectedHeadSha: "abc123", method: "squash" })).toEqual({ merged: true, sha: "sq1" });
    expect(calls[0]!.body).toEqual({ sha: "abc123", should_remove_source_branch: false, squash: true });

    for (const s of [405, 406, 409, 422]) {
      status = s;
      const r = await forge.mergeChangeRequest(7, { expectedHeadSha: "abc123", method: "merge" });
      expect(r.merged).toBe(false);
      expect(r.message).toContain(String(s));
    }
    expect(calls.at(-1)!.body.squash).toBe(false);

    status = 500;
    await expect(forge.mergeChangeRequest(7, { expectedHeadSha: "abc123", method: "merge" })).rejects.toBeInstanceOf(GitLabApiError);
  });

  it("AC-2 squash merge sends squash_commit_message with (!N) and the ticket body", async () => {
    const { forge, calls } = gitlab({
      [`PUT ${GL}/merge_requests/12/merge`]: { body: mr({ iid: 12, state: "merged", squash_commit_sha: "sq1", merge_commit_sha: null }) },
    });
    await forge.mergeChangeRequest(12, {
      expectedHeadSha: "abc123",
      method: "squash",
      commit: { title: "Add login", body: "codeplant ticket: gitlab:group/app#7" },
    });
    expect(calls[0]!.body).toEqual({
      sha: "abc123",
      should_remove_source_branch: false,
      squash: true,
      squash_commit_message: "Add login (!12)\n\ncodeplant ticket: gitlab:group/app#7",
    });
  });

  it("AC-5 merge sends squash false and no squash_commit_message", async () => {
    const { forge, calls } = gitlab({
      [`PUT ${GL}/merge_requests/12/merge`]: { body: mr({ iid: 12, state: "merged", merge_commit_sha: "m1" }) },
    });
    await forge.mergeChangeRequest(12, {
      expectedHeadSha: "abc123",
      method: "merge",
      commit: { title: "Add login", body: "codeplant ticket: gitlab:group/app#7" },
    });
    expect(calls[0]!.body.squash).toBe(false);
    expect(calls[0]!.body).not.toHaveProperty("squash_commit_message");
  });

  it("throws errors carrying status and a body excerpt", async () => {
    const { forge } = gitlab({ [`GET ${GL}/issues/99`]: { status: 404, body: { message: "404 Not found" } } });
    await expect(forge.getTicket(99)).rejects.toThrow(/404.*Not found/);
  });

  it("lists MR notes, posts comments, finds MRs for a commit", async () => {
    const { forge, calls } = gitlab({
      [`GET ${GL}/merge_requests/7/notes`]: {
        body: [
          { id: 1, body: "approved this merge request", author: { username: "alice" }, created_at: "t1", system: true },
          { id: 2, body: "please rename", author: { username: "alice" }, created_at: "t2", system: false },
        ],
      },
      [`POST ${GL}/merge_requests/7/notes`]: { status: 201, body: { id: 42 } },
      [`POST ${GL}/issues/3/notes`]: { status: 201, body: { id: 43 } },
      [`GET ${GL}/repository/commits/deadbeef/merge_requests`]: { body: [mr({ iid: 7 }), mr({ iid: 11 })] },
    });
    expect(await forge.listChangeRequestComments(7, 0)).toEqual([{ id: 2, author: "alice", body: "please rename", createdAt: "t2" }]);
    expect(await forge.postChangeRequestComment(7, "done")).toBe(42);
    expect(calls.at(-1)!.body).toEqual({ body: "done" });
    expect(await forge.postComment(3, "round 1")).toBe(43);
    expect(await forge.changeRequestsForCommit("deadbeef")).toEqual([7, 11]);
  });

  it("lists merged MRs since a date with merge/squash sha", async () => {
    const since = new Date("2026-12-01T00:00:00Z");
    const { forge, calls } = gitlab({
      [`GET ${GL}/merge_requests`]: {
        body: [
          mr({ iid: 1, state: "merged", merged_at: "2026-12-05T00:00:00Z", merge_commit_sha: "m1" }),
          mr({ iid: 2, state: "merged", merged_at: "2026-12-02T00:00:00Z", squash_commit_sha: "s2" }),
          mr({ iid: 3, state: "merged", merged_at: "2026-11-20T00:00:00Z", merge_commit_sha: "m3" }),
        ],
      },
    });
    const merged = await forge.listMergedChangeRequests(since);
    expect(merged.map((m) => [m.number, m.mergeSha])).toEqual([
      [1, "m1"],
      [2, "s2"],
    ]);
    expect(merged[0]).toMatchObject({ body: "Closes #3", author: "codeplant-bot", headRef: "codeplant/3-multiply", mergedAt: "2026-12-05T00:00:00Z" });
    expect(calls[0]!.url.searchParams.get("state")).toBe("merged");
    expect(calls[0]!.url.searchParams.get("updated_after")).toBe(since.toISOString());
  });

  it("adds and removes labels on issues and MRs, ignoring 404 on remove", async () => {
    const { forge, calls } = gitlab({
      [`PUT ${GL}/issues/3`]: { body: {} },
      [`PUT ${GL}/merge_requests/7`]: { status: 404, body: { message: "404 Not found" } },
    });
    await forge.addLabels({ kind: "ticket", number: 3 }, ["codeplant:planning", "x"]);
    expect(calls[0]!.body).toEqual({ add_labels: "codeplant:planning,x" });
    await forge.removeLabel({ kind: "ticket", number: 3 }, "codeplant:planning");
    expect(calls[1]!.body).toEqual({ remove_labels: "codeplant:planning" });
    await expect(forge.removeLabel({ kind: "change_request", number: 7 }, "x")).resolves.toBeUndefined();
    await expect(forge.addLabels({ kind: "change_request", number: 7 }, ["x"])).rejects.toThrow(/404/);
  });

  it("AC-11 closeTicket sends PUT to the issue with state_event close", async () => {
    const { forge, calls } = gitlab({ [`PUT ${GL}/issues/3`]: { body: {} } });
    await forge.closeTicket(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PUT");
    expect(calls[0]!.url.pathname).toBe(`${GL}/issues/3`);
    expect(calls[0]!.body).toEqual({ state_event: "close" });
  });
});

// ---- GitHub ----

const GH = "/repos/acme/app";

function github(routes: Record<string, Handler | Reply>) {
  const f = fakeFetch(routes);
  return { forge: GitHubForge.fromToken("acme/app", "ghp_x", { fetch: f.fetch }), calls: f.calls };
}

const pull = (over: Record<string, unknown> = {}) => ({
  number: 12,
  html_url: "https://github.com/acme/app/pull/12",
  state: "open",
  merged: false,
  merged_at: null,
  merge_commit_sha: null,
  title: "Add multiply",
  body: "Closes #3",
  user: { login: "codeplant[bot]" },
  head: { sha: "abc123", ref: "codeplant/3-multiply" },
  base: { sha: "base0", ref: "main" },
  updated_at: "2026-12-05T00:00:00Z",
  ...over,
});

describe("GitHubForge", () => {
  it("AC-18 checkRepoAccess maps 200, 401 and 404 to ok, bad_token and no_repo", async () => {
    expect(await github({ [`GET ${GH}`]: { body: { id: 1 } } }).forge.checkRepoAccess()).toEqual({ status: "ok" });
    expect((await github({ [`GET ${GH}`]: { status: 401, body: { message: "Bad credentials" } } }).forge.checkRepoAccess()).status).toBe("bad_token");
    expect((await github({ [`GET ${GH}`]: { status: 404, body: { message: "Not Found" } } }).forge.checkRepoAccess()).status).toBe("no_repo");
  });

  it("AC-18 labelExists returns true for a known label and false for a 404", async () => {
    expect(await github({ [`GET ${GH}/labels/codeplant`]: { body: { name: "codeplant" } } }).forge.labelExists("codeplant")).toBe(true);
    expect(await github({ [`GET ${GH}/labels/codeplant`]: { status: 404, body: { message: "Not Found" } } }).forge.labelExists("codeplant")).toBe(false);
  });

  it("AC-17 GitHub currentUser calls GET /user and returns the login", async () => {
    const { forge, calls } = github({ "GET /user": { body: { login: "octocat", id: 1 } } });
    expect(await forge.currentUser()).toBe("octocat");
    expect(calls).toHaveLength(1);
  });

  it("AC-17 GitHub createLabel posts name, color and description to /repos/acme/app/labels", async () => {
    const { forge, calls } = github({ [`POST ${GH}/labels`]: { status: 201, body: { id: 5, name: "codeplant" } } });
    await forge.createLabel("codeplant", { color: "0e8a16", description: "Start codeplant on this ticket" });
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ name: "codeplant", color: "0e8a16", description: "Start codeplant on this ticket" });
  });

  it("AC-19 GitHub createTicket, linkSubIssue and closeTicketNotPlanned call the issues and sub-issues APIs", async () => {
    setFlag("sub_issues", true);
    const { forge, calls } = github({
      [`POST ${GH}/issues`]: {
        status: 201,
        body: {
          id: 9041,
          number: 41,
          title: "Part 1",
          body: "AC-1",
          user: { login: "codeplant[bot]" },
          html_url: "https://github.com/acme/app/issues/41",
          labels: [{ name: "codeplant" }, { name: "codeplant:planning" }],
        },
      },
      [`GET ${GH}/issues/41`]: { body: { id: 9041, number: 41 } },
      [`POST ${GH}/issues/38/sub_issues`]: { status: 201, body: { id: 9038, number: 38 } },
      [`PATCH ${GH}/issues/41`]: { body: { id: 9041, number: 41, state: "closed" } },
    });
    const ticket = await forge.createTicket({ title: "Part 1", body: "AC-1", labels: ["codeplant", "codeplant:planning"] });
    expect(ticket).toEqual({
      number: 41,
      title: "Part 1",
      body: "AC-1",
      author: "codeplant[bot]",
      url: "https://github.com/acme/app/issues/41",
      labels: ["codeplant", "codeplant:planning"],
    });
    expect(calls[0]!.method).toBe("POST");
    expect(calls[0]!.url.pathname).toBe(`${GH}/issues`);
    expect(calls[0]!.body).toEqual({ title: "Part 1", body: "AC-1", labels: ["codeplant", "codeplant:planning"] });

    await forge.linkSubIssue(38, 41);
    expect(calls[1]!.method).toBe("GET");
    expect(calls[1]!.url.pathname).toBe(`${GH}/issues/41`);
    expect(calls[2]!.method).toBe("POST");
    expect(calls[2]!.url.pathname).toBe(`${GH}/issues/38/sub_issues`);
    expect(calls[2]!.body).toEqual({ sub_issue_id: 9041 });

    await forge.closeTicketNotPlanned(41);
    expect(calls[3]!.method).toBe("PATCH");
    expect(calls[3]!.url.pathname).toBe(`${GH}/issues/41`);
    expect(calls[3]!.body).toEqual({ state: "closed", state_reason: "not_planned" });
    expect(calls).toHaveLength(4);
  });

  it("createTicket, linkSubIssue and closeTicketNotPlanned refuse to run while sub_issues is off (GitHub)", async () => {
    const { forge, calls } = github({});
    await expect(forge.createTicket({ title: "t", body: "b", labels: [] })).rejects.toThrow(/sub_issues/);
    await expect(forge.linkSubIssue(38, 41)).rejects.toThrow(/sub_issues/);
    await expect(forge.closeTicketNotPlanned(41)).rejects.toThrow(/sub_issues/);
    expect(calls).toHaveLength(0);
  });

  it("exposes kind and ticket labels", async () => {
    const { forge } = github({
      [`GET ${GH}/issues/3`]: {
        body: {
          number: 3,
          title: "Multiply",
          body: null,
          user: { login: "alice" },
          html_url: "https://github.com/acme/app/issues/3",
          labels: [{ id: 1, name: "codeplant" }, "legacy-string-label"],
        },
      },
    });
    expect(forge.kind).toBe("github");
    expect((await forge.getTicket(3)).labels).toEqual(["codeplant", "legacy-string-label"]);
  });

  it("gets, updates and comments on pull requests", async () => {
    const { forge, calls } = github({
      [`GET ${GH}/pulls/12`]: { body: pull() },
      [`GET ${GH}/pulls/13`]: { body: pull({ number: 13, state: "closed", merged: true, merged_at: "2026-12-05T00:00:00Z" }) },
      [`GET ${GH}/pulls/14`]: { body: pull({ number: 14, state: "closed" }) },
      [`PATCH ${GH}/pulls/12`]: { body: pull() },
      [`GET ${GH}/issues/12/comments`]: {
        body: [
          { id: 5, user: { login: "alice" }, body: "nit", created_at: "t5" },
          { id: 3, user: { login: "bob" }, body: "old", created_at: "t3" },
        ],
      },
      [`POST ${GH}/issues/12/comments`]: { status: 201, body: { id: 77 } },
    });
    expect(await forge.getChangeRequest(12)).toEqual({
      number: 12,
      url: "https://github.com/acme/app/pull/12",
      state: "open",
      headSha: "abc123",
      headRef: "codeplant/3-multiply",
      baseRef: "main",
      author: "codeplant[bot]",
      title: "Add multiply",
    });
    expect((await forge.getChangeRequest(13)).state).toBe("merged");
    expect((await forge.getChangeRequest(14)).state).toBe("closed");
    await forge.updateChangeRequestBody(12, "new");
    expect(calls.at(-1)!.body).toEqual({ body: "new" });
    expect((await forge.listChangeRequestComments(12, 3)).map((c) => c.id)).toEqual([5]);
    expect(await forge.postChangeRequestComment(12, "hi")).toBe(77);
  });

  it("merges with sha guard and maps 405/409 to merged:false", async () => {
    let status = 200;
    const { forge, calls } = github({
      [`PUT ${GH}/pulls/12/merge`]: () =>
        status === 200
          ? { body: { sha: "merged1", merged: true, message: "Pull Request successfully merged" } }
          : { status, body: { message: status === 409 ? "Head branch was modified. Review and try the merge again." : "Pull Request is not mergeable" } },
    });
    expect(await forge.mergeChangeRequest(12, { expectedHeadSha: "abc123", method: "squash" })).toEqual({ merged: true, sha: "merged1" });
    expect(calls[0]!.body).toEqual({ sha: "abc123", merge_method: "squash" });
    status = 409;
    const r = await forge.mergeChangeRequest(12, { expectedHeadSha: "abc123", method: "merge" });
    expect(r.merged).toBe(false);
    expect(r.message).toMatch(/Head branch was modified/);
    status = 405;
    expect((await forge.mergeChangeRequest(12, { expectedHeadSha: "abc123", method: "merge" })).merged).toBe(false);
    status = 403;
    await expect(forge.mergeChangeRequest(12, { expectedHeadSha: "abc123", method: "merge" })).rejects.toThrow();
  });

  it("AC-1 squash merge sends the change request title with (#N) and the ticket body", async () => {
    const { forge, calls } = github({
      [`PUT ${GH}/pulls/10/merge`]: { body: { sha: "merged1", merged: true, message: "Pull Request successfully merged" } },
    });
    await forge.mergeChangeRequest(10, {
      expectedHeadSha: "abc123",
      method: "squash",
      commit: { title: "use simple english (codeplant #7)", body: "codeplant ticket: github:lukjaki/codeplant#7" },
    });
    expect(calls[0]!.body).toMatchObject({
      commit_title: "use simple english (codeplant #7) (#10)",
      commit_message: "codeplant ticket: github:lukjaki/codeplant#7",
    });
  });

  it("AC-4 merge and rebase send no commit_title and no commit_message", async () => {
    const { forge, calls } = github({
      [`PUT ${GH}/pulls/10/merge`]: { body: { sha: "merged1", merged: true, message: "Pull Request successfully merged" } },
    });
    const commit = { title: "use simple english (codeplant #7)", body: "codeplant ticket: github:lukjaki/codeplant#7" };
    for (const method of ["merge", "rebase"] as const) {
      await forge.mergeChangeRequest(10, { expectedHeadSha: "abc123", method, commit });
      expect(calls.at(-1)!.body).toEqual({ sha: "abc123", merge_method: method });
    }
  });

  it("finds PRs for a commit and lists merged PRs with mergeSha", async () => {
    const { forge } = github({
      [`GET ${GH}/commits/deadbeef/pulls`]: { body: [pull({ number: 12 }), pull({ number: 15 })] },
      [`GET ${GH}/pulls`]: {
        body: [
          pull({ number: 20, state: "closed", merged_at: "2026-12-05T00:00:00Z", merge_commit_sha: "mc20" }),
          pull({ number: 21, state: "closed", merged_at: null }),
          pull({ number: 22, state: "closed", merged_at: "2026-11-01T00:00:00Z", merge_commit_sha: "mc22", updated_at: "2026-11-01T00:00:00Z" }),
        ],
      },
    });
    expect(await forge.changeRequestsForCommit("deadbeef")).toEqual([12, 15]);
    const merged = await forge.listMergedChangeRequests(new Date("2026-12-01T00:00:00Z"));
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ number: 20, mergeSha: "mc20", headRef: "codeplant/3-multiply" });
  });

  it("adds labels and ignores 404 when removing", async () => {
    const { forge, calls } = github({
      [`POST ${GH}/issues/3/labels`]: { body: [{ name: "a" }] },
      [`DELETE ${GH}/issues/3/labels/codeplant%3Aplanning`]: { status: 404, body: { message: "Label does not exist" } },
      [`DELETE ${GH}/issues/12/labels/x`]: { status: 500, body: { message: "boom" } },
    });
    await forge.addLabels({ kind: "ticket", number: 3 }, ["a"]);
    expect(calls[0]!.body).toEqual({ labels: ["a"] });
    await expect(forge.removeLabel({ kind: "ticket", number: 3 }, "codeplant:planning")).resolves.toBeUndefined();
    await expect(forge.removeLabel({ kind: "change_request", number: 12 }, "x")).rejects.toThrow();
  });

  it("AC-11 closeTicket sends PATCH to the issue with state closed", async () => {
    const { forge, calls } = github({ [`PATCH ${GH}/issues/3`]: { body: { number: 3, state: "closed" } } });
    await forge.closeTicket(3);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.method).toBe("PATCH");
    expect(calls[0]!.url.pathname).toBe(`${GH}/issues/3`);
    expect(calls[0]!.body).toEqual({ state: "closed" });
  });
});

// ---- webhooks ----

const sign = (secret: string, body: string) => "sha256=" + createHmac("sha256", secret).update(body).digest("hex");

describe("GitHubWebhookParser", () => {
  const p = new GitHubWebhookParser();
  const body = JSON.stringify({ zen: "Keep it logically awesome.", hook_id: 1 });

  it("verifies x-hub-signature-256 case-insensitively and rejects bad signatures", () => {
    expect(p.verify({ "X-Hub-Signature-256": sign("s3cret", body) }, body, "s3cret")).toBe(true);
    expect(p.verify({ "x-hub-signature-256": sign("wrong", body) }, body, "s3cret")).toBe(false);
    expect(p.verify({ "x-hub-signature-256": sign("s3cret", body) }, body + " ", "s3cret")).toBe(false);
    expect(p.verify({ "x-hub-signature-256": "sha256=short" }, body, "s3cret")).toBe(false);
    expect(p.verify({}, body, "s3cret")).toBe(false);
  });

  it("parses ping and labeled issues", () => {
    expect(p.parse({ "X-GitHub-Event": "ping" }, body)).toEqual([{ kind: "ping" }]);
    const labeled = JSON.stringify({
      action: "labeled",
      issue: { number: 3, title: "Multiply", labels: [{ name: "codeplant" }] },
      label: { id: 1, name: "codeplant", color: "ededed" },
      repository: { full_name: "acme/app" },
      sender: { login: "alice", type: "User" },
    });
    expect(p.parse({ "x-github-event": "issues" }, labeled)).toEqual([{ kind: "ticket_labeled", ticket: 3, label: "codeplant", actor: "alice" }]);
    expect(p.parse({ "x-github-event": "issues" }, labeled.replace('"labeled"', '"unlabeled"'))).toEqual([]);
  });

  it("distinguishes issue comments from PR comments", () => {
    const comment = (pr: boolean) =>
      JSON.stringify({
        action: "created",
        issue: { number: pr ? 12 : 3, title: "t", ...(pr ? { pull_request: { url: "https://api.github.com/repos/acme/app/pulls/12" } } : {}) },
        comment: { id: 900, user: { login: "bob" }, body: "answer", created_at: "2026-12-01T00:00:00Z" },
        sender: { login: "bob" },
      });
    const c = { id: 900, author: "bob", body: "answer", createdAt: "2026-12-01T00:00:00Z" };
    expect(p.parse({ "x-github-event": "issue_comment" }, comment(false))).toEqual([{ kind: "ticket_comment", ticket: 3, comment: c }]);
    expect(p.parse({ "x-github-event": "issue_comment" }, comment(true))).toEqual([{ kind: "change_request_comment", number: 12, comment: c }]);
  });

  it("parses pull_request updates and closes", () => {
    const pr = (action: string, merged = false) =>
      JSON.stringify({ action, number: 12, pull_request: { number: 12, merged, head: { sha: "def456", ref: "b" } }, sender: { login: "carol" } });
    for (const a of ["opened", "reopened", "synchronize"]) {
      expect(p.parse({ "x-github-event": "pull_request" }, pr(a))).toEqual([{ kind: "change_request_updated", number: 12, headSha: "def456", actor: "carol" }]);
    }
    expect(p.parse({ "x-github-event": "pull_request" }, pr("closed", true))).toEqual([{ kind: "change_request_closed", number: 12, merged: true }]);
    expect(p.parse({ "x-github-event": "pull_request" }, pr("closed"))).toEqual([{ kind: "change_request_closed", number: 12, merged: false }]);
    expect(p.parse({ "x-github-event": "pull_request" }, pr("edited"))).toEqual([]);
  });

  it("returns [] for unknown events and garbage", () => {
    expect(p.parse({ "x-github-event": "star" }, body)).toEqual([]);
    expect(p.parse({ "x-github-event": "issues" }, "not json")).toEqual([]);
    expect(p.parse({}, body)).toEqual([]);
  });
});

describe("GitLabWebhookParser", () => {
  const p = new GitLabWebhookParser();

  it("verifies x-gitlab-token in constant time, case-insensitively", () => {
    expect(p.verify({ "X-Gitlab-Token": "tok" }, "{}", "tok")).toBe(true);
    expect(p.verify({ "x-gitlab-token": "tok2" }, "{}", "tok")).toBe(false);
    expect(p.verify({ "x-gitlab-token": "tox" }, "{}", "tok")).toBe(false);
    expect(p.verify({}, "{}", "tok")).toBe(false);
  });

  it("detects newly added labels on Issue Hook", () => {
    const body = JSON.stringify({
      object_kind: "issue",
      event_type: "issue",
      user: { id: 1, name: "Alice", username: "alice" },
      project: { path_with_namespace: "group/sub/repo" },
      object_attributes: { id: 555, iid: 3, title: "Multiply", action: "update", state: "opened" },
      labels: [{ id: 1, title: "bug" }, { id: 2, title: "codeplant" }, { id: 3, title: "p1" }],
      changes: {
        labels: {
          previous: [{ id: 1, title: "bug" }, { id: 4, title: "stale" }],
          current: [{ id: 1, title: "bug" }, { id: 2, title: "codeplant" }, { id: 3, title: "p1" }],
        },
      },
    });
    expect(p.parse({ "X-Gitlab-Event": "Issue Hook" }, body)).toEqual([
      { kind: "ticket_labeled", ticket: 3, label: "codeplant", actor: "alice" },
      { kind: "ticket_labeled", ticket: 3, label: "p1", actor: "alice" },
    ]);
    const noLabels = JSON.parse(body);
    delete noLabels.changes;
    expect(p.parse({ "x-gitlab-event": "Issue Hook" }, JSON.stringify(noLabels))).toEqual([]);
  });

  it("parses Note Hook on issues and MRs, skipping system notes", () => {
    const note = (type: "Issue" | "MergeRequest", system = false) =>
      JSON.stringify({
        object_kind: "note",
        user: { username: "bob" },
        object_attributes: { id: 1234, note: "looks good", noteable_type: type, created_at: "2026-12-01 10:00:00 UTC", system },
        ...(type === "Issue" ? { issue: { id: 555, iid: 3 } } : { merge_request: { id: 9001, iid: 7 } }),
      });
    const c = { id: 1234, author: "bob", body: "looks good", createdAt: "2026-12-01 10:00:00 UTC" };
    expect(p.parse({ "x-gitlab-event": "Note Hook" }, note("Issue"))).toEqual([{ kind: "ticket_comment", ticket: 3, comment: c }]);
    expect(p.parse({ "x-gitlab-event": "Note Hook" }, note("MergeRequest"))).toEqual([{ kind: "change_request_comment", number: 7, comment: c }]);
    expect(p.parse({ "x-gitlab-event": "Note Hook" }, note("Issue", true))).toEqual([]);
  });

  it("parses Merge Request Hook actions", () => {
    const hook = (attrs: Record<string, unknown>) =>
      JSON.stringify({
        object_kind: "merge_request",
        user: { username: "carol" },
        object_attributes: { id: 9001, iid: 7, last_commit: { id: "def456", message: "wip" }, ...attrs },
      });
    const h = { "x-gitlab-event": "Merge Request Hook" };
    const updated = [{ kind: "change_request_updated", number: 7, headSha: "def456", actor: "carol" }];
    expect(p.parse(h, hook({ action: "open" }))).toEqual(updated);
    expect(p.parse(h, hook({ action: "reopen" }))).toEqual(updated);
    expect(p.parse(h, hook({ action: "update", oldrev: "abc123" }))).toEqual(updated);
    expect(p.parse(h, hook({ action: "update" }))).toEqual([]); // title/description edit, no new commits
    expect(p.parse(h, hook({ action: "close" }))).toEqual([{ kind: "change_request_closed", number: 7, merged: false }]);
    expect(p.parse(h, hook({ action: "merge" }))).toEqual([{ kind: "change_request_closed", number: 7, merged: true }]);
    expect(p.parse(h, hook({ action: "approved" }))).toEqual([]);
  });
});

describe("webhookParser", () => {
  it("returns the parser for the forge kind", () => {
    expect(webhookParser("github")).toBeInstanceOf(GitHubWebhookParser);
    expect(webhookParser("gitlab").kind).toBe("gitlab");
  });
});

describe("ticketUrl", () => {
  it("AC-1 ticketUrl builds GitHub and GitLab issue URLs from the project config", () => {
    expect(ticketUrl({ forge: "github", repo: "owner/repo", gitlab_base_url: "https://gitlab.com" }, 18)).toBe("https://github.com/owner/repo/issues/18");
    expect(ticketUrl({ forge: "gitlab", repo: "group/name", gitlab_base_url: "https://gitlab.example.com" }, 18)).toBe(
      "https://gitlab.example.com/group/name/-/issues/18",
    );
    expect(ticketUrl({ forge: "gitlab", repo: "group/name", gitlab_base_url: "https://gitlab.example.com/" }, 18)).toBe(
      "https://gitlab.example.com/group/name/-/issues/18",
    );
  });
});

describe("FakeForge sub-issue operations", () => {
  it("AC-19 AC-20 FakeForge creates open tickets, records sub-issue links and not-planned closes", async () => {
    const forge = new FakeForge();
    forge.addTicket(38, "Parent", "spec", "alice");
    const a = await forge.createTicket({ title: "Part 1", body: "AC-1", labels: ["codeplant"] });
    const b = await forge.createTicket({ title: "Part 2", body: "AC-2", labels: ["codeplant", "extra"] });
    expect(a.number).toBe(39);
    expect(b.number).toBe(40);
    expect(b.labels).toEqual(["codeplant", "extra"]);
    expect(forge.tickets.get(39)?.state).toBe("open");
    expect((await forge.getTicket(40)).body).toBe("AC-2");

    await forge.linkSubIssue(38, 39);
    await forge.linkSubIssue(38, 40);
    expect(forge.subIssueLinks).toEqual([
      { parent: 38, child: 39 },
      { parent: 38, child: 40 },
    ]);

    await forge.closeTicketNotPlanned(40);
    expect(forge.tickets.get(40)?.state).toBe("closed");
    expect(forge.closedNotPlanned).toEqual([40]);
    expect(forge.tickets.get(38)?.state).toBe("open");
  });
});
