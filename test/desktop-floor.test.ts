import { describe, expect, it } from "vitest";
import { factories } from "../desktop/floor/model.js";
import { fetchDetail, floorProjects, issueUrl, reviewUrl, webUrl } from "../desktop/src/floor.js";

const config = `projects:
  - id: studio
    repo: art/studio
    agent: { driver: codex, model: small }
    agents:
      review: { driver: acp, command: private-command }
  - id: docs
    forge: gitlab
    gitlab_base_url: https://forge.example/dev/
    repo: team/sub/docs
`;
const projects = floorProjects(null, config, true);
const [studio, docs] = projects;
const server = "http://127.0.0.1:7420";

describe("desktop factory floor", () => {
  it("uses only server-visible projects online and strips sensitive fields in both modes", () => {
    const visible = floorProjects([{ id: "studio", repo: "art/studio", forge: "github", secret: "hidden" }], config);
    expect(visible).toEqual([studio]);
    expect(visible[0]?.agents).toMatchObject({ implement: "Codex · small", review: "ACP" });
    expect(JSON.stringify(projects)).not.toContain("private-command");
    expect(JSON.stringify(visible)).not.toContain("hidden");
    expect(floorProjects(null, config)).toEqual([]);
  });

  it("builds issue and review links for the matching repo only", () => {
    expect(issueUrl(studio, 12)).toBe("https://github.com/art/studio/issues/12");
    expect(issueUrl(docs, 9)).toBe("https://forge.example/dev/team/sub/docs/-/issues/9");
    for (const [p, url] of [
      [studio, "https://github.com/art/studio/pull/42"],
      [docs, "https://forge.example/dev/team/sub/docs/-/merge_requests/8"],
    ] as const) {
      expect(reviewUrl(p, url)).toBe(url);
      expect(reviewUrl(p, url + "/../../evil")).toBeUndefined();
    }
    expect(reviewUrl(studio, "https://example.com/art/studio/pull/42")).toBeUndefined();
    expect(issueUrl(studio, -1)).toBeUndefined();
    for (const url of ["javascript:alert(1)", "file:///etc/hosts", "https://user:pass@github.com/", "not a url"]) {
      expect(webUrl(url)).toBeUndefined();
    }
  });

  it("keeps idle factories and packs simultaneous jobs without collisions", () => {
    const jobs = Array.from({ length: 28 }, (_, i) => ({
      id: String(i),
      project_id: "studio",
      ticket_number: 8,
      state: i ? "implementing" : "in_review",
    }));
    const [factory, idle] = factories({ projects, jobs, server, status: "live", runner: "running-owned" });
    expect(idle?.tickets).toEqual([]);
    expect(factory?.lines).toHaveLength(2);
    expect(factory?.wait).toBe(1);
    expect(factory?.active).toBe(27);
    expect(factory?.tickets[0]?.line.name).toBe("ACP");
    expect(new Set(factory?.tickets.map((t) => [t.line.idx, t.row, t.slot].join("-"))).size).toBe(jobs.length);
  });

  it("requests only the selected job and reads its sub-issue, branch and activity", async () => {
    const job = { id: "a/b", sub_issue: 13, branch: "fix", activity: { action: "Testing" }, worktree: "/private/path" };
    const detail = await fetchDetail(
      {
        getJson: async (url) => {
          expect(url).toBe(server + "/api/jobs/a%2Fb");
          return { status: 200, body: { job } };
        },
      },
      server,
      job.id,
    );
    expect(detail).toEqual({ id: job.id, issue: 13, branch: "fix", activity: "Testing" });
    expect(await fetchDetail({ getJson: async () => ({ status: 403, body: {} }) }, server, job.id)).toEqual({
      id: job.id,
      unavailable: true,
    });
  });
});
