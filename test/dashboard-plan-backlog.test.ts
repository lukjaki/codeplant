import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { api } from "../dashboard/src/api.ts";

/** The backlog column of the production plan chart (ticket #49, flag `production_plan`). */
describe("production plan backlog (dashboard)", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  function stubFetch() {
    const calls: { url: string; init: RequestInit }[] = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, init });
      return new Response(JSON.stringify({ plan: {}, window_state: {}, issues: [{ number: 9, title: "Nine", url: "u" }] }), { status: 200 });
    });
    return calls;
  }

  const headersOf = (init: RequestInit) => new Headers(init.headers);

  it("AC-31 api.planBacklogAdd posts {ticket, before} to /api/projects/<id>/plan/backlog-add with no Authorization header", async () => {
    const calls = stubFetch();
    await api.planBacklogAdd("app", 9, "app-2");
    expect(calls).toHaveLength(1);
    expect(calls[0]!.url).toBe("/api/projects/app/plan/backlog-add");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ ticket: 9, before: "app-2" });
    expect(headersOf(calls[0]!.init).has("authorization")).toBe(false);
    expect(await api.planBacklog("app")).toEqual([{ number: 9, title: "Nine", url: "u" }]);
    expect(calls[1]!.url).toBe("/api/projects/app/plan/backlog");
  });

  it("AC-32 api.planBacklogRemove posts {job_id} to /api/projects/<id>/plan/backlog-remove", async () => {
    const calls = stubFetch();
    await api.planBacklogRemove("app", "app-2");
    expect(calls[0]!.url).toBe("/api/projects/app/plan/backlog-remove");
    expect(calls[0]!.init.method).toBe("POST");
    expect(JSON.parse(String(calls[0]!.init.body))).toEqual({ job_id: "app-2" });
    expect(headersOf(calls[0]!.init).has("authorization")).toBe(false);
  });

  it("AC-33 no file in dashboard/src names a forge host (api.github.com, /api/v4) or reads a token", () => {
    const dir = join(import.meta.dirname, "..", "dashboard", "src");
    const files = readdirSync(dir, { recursive: true, encoding: "utf8" }).filter((f) => /\.(ts|tsx)$/.test(f));
    expect(files.length).toBeGreaterThan(0);
    for (const f of files) {
      const text = readFileSync(join(dir, f), "utf8");
      expect(text, f).not.toMatch(/api\.github\.com|\/api\/v4|gitlab\.com\/api/);
      expect(text, f).not.toMatch(/\b(access_)?token\b|authorization|private-token/i);
    }
    // Label changes go through the server's backlog endpoints only.
    const view = readFileSync(join(dir, "views", "PlanView.tsx"), "utf8");
    expect(view).toContain("api.planBacklogAdd");
    expect(view).toContain("api.planBacklogRemove");
  });
});
