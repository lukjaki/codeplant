import { describe, expect, it } from "vitest";
import { setFlag } from "../src/flags.js";
import { GitHubForge } from "../src/forge/github.js";
import { GitLabForge } from "../src/forge/gitlab.js";

interface Call {
  method: string;
  url: URL;
}

type Reply = { body: unknown; headers?: Record<string, string> };

function fakeFetch(routes: Record<string, Reply>) {
  const calls: Call[] = [];
  const impl = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const url = new URL(typeof input === "string" ? input : input instanceof URL ? input.href : input.url);
    const method = (init?.method ?? "GET").toUpperCase();
    calls.push({ method, url });
    const route = routes[`${method} ${url.pathname}`];
    if (!route) return new Response(JSON.stringify({ message: `no route for ${method} ${url.pathname}` }), { status: 599 });
    return new Response(JSON.stringify(route.body), { status: 200, headers: { "content-type": "application/json", ...(route.headers ?? {}) } });
  };
  return { fetch: impl as typeof fetch, calls };
}

const GH = "/repos/acme/app";
const GL = "/api/v4/projects/group%2Frepo";

const ghIssue = (number: number, labels: string[], pr = false) => ({
  number,
  title: `Issue ${number}`,
  html_url: `https://github.com/acme/app/issues/${number}`,
  labels: labels.map((name) => ({ name })),
  ...(pr ? { pull_request: { url: "x" } } : {}),
});

function github() {
  const f = fakeFetch({ [`GET ${GH}/issues`]: { body: [ghIssue(1, ["bug"]), ghIssue(2, ["codeplant"]), ghIssue(3, [], true), ghIssue(4, [])] } });
  return { forge: GitHubForge.fromToken("acme/app", "ghp_x", { fetch: f.fetch }), calls: f.calls };
}

function gitlab() {
  const f = fakeFetch({
    [`GET ${GL}/issues`]: {
      body: [
        { iid: 7, title: "Seven", description: null, author: null, web_url: "https://gitlab.example.com/group/repo/-/issues/7", labels: ["bug"] },
      ],
      headers: { "x-next-page": "" },
    },
  });
  const forge = new GitLabForge({ baseUrl: "https://gitlab.example.com/", project: "group/repo", token: "glpat-x", fetch: f.fetch });
  return { forge, calls: f.calls };
}

describe("Forge.listBacklog", () => {
  it("AC-30 GitHubForge.listBacklog returns only open issues without the codeplant label and skips pull requests", async () => {
    setFlag("production_plan", true);
    const { forge, calls } = github();
    expect(await forge.listBacklog("codeplant")).toEqual([
      { number: 1, title: "Issue 1", url: "https://github.com/acme/app/issues/1" },
      { number: 4, title: "Issue 4", url: "https://github.com/acme/app/issues/4" },
    ]);
    expect(calls[0]!.url.searchParams.get("state")).toBe("open");
  });

  it("AC-30 GitLabForge.listBacklog asks for state=opened and not[labels]=codeplant and returns those issues", async () => {
    setFlag("production_plan", true);
    const { forge, calls } = gitlab();
    expect(await forge.listBacklog("codeplant")).toEqual([
      { number: 7, title: "Seven", url: "https://gitlab.example.com/group/repo/-/issues/7" },
    ]);
    expect(calls[0]!.url.searchParams.get("state")).toBe("opened");
    expect(calls[0]!.url.searchParams.get("not[labels]")).toBe("codeplant");
  });

  it("AC-30 listBacklog throws on both adapters with production_plan off, and works after setFlag on", async () => {
    await expect(github().forge.listBacklog("codeplant")).rejects.toThrow(/production_plan/);
    await expect(gitlab().forge.listBacklog("codeplant")).rejects.toThrow(/production_plan/);
    setFlag("production_plan", true);
    expect(await github().forge.listBacklog("codeplant")).toHaveLength(2);
    expect(await gitlab().forge.listBacklog("codeplant")).toHaveLength(1);
  });
});
