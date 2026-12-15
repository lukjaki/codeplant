import { describe, expect, it } from "vitest";
import { restartBannerText } from "../src/format.ts";
import type { ProcessStatus, Status } from "../src/types.ts";

const old = { version: "0.0.1", hash: "aaaaaaaa11111111" };
const now = { version: "0.0.2", hash: "bbbbbbbb22222222" };
const fine: ProcessStatus = { restart_needed: false, start: old, current: old };
const stale: ProcessStatus = { restart_needed: true, start: old, current: now };

describe("restart banner", () => {
  it("AC-8 names the server process when the server needs a restart", () => {
    const text = restartBannerText({ server: stale, run: null })!;
    expect(text).toContain("the server process");
    expect(text).not.toContain("codeplant run");
    expect(text).toContain("0.0.1 (aaaaaaaa)");
    expect(text).toContain("0.0.2 (bbbbbbbb)");
  });

  it("AC-8 names the run process when the run process needs a restart", () => {
    const text = restartBannerText({ server: fine, run: { ...stale, updated_at: "2026-12-15T00:00:00Z" } })!;
    expect(text).toContain("`codeplant run` process");
    expect(text).not.toContain("server process");
  });

  it("AC-8 names both processes, and shows no banner when no restart is needed", () => {
    const both: Status = { server: stale, run: { ...stale, updated_at: "" } };
    expect(restartBannerText(both)).toMatch(/server process.*and the `codeplant run` process/);
    expect(restartBannerText({ server: fine, run: null })).toBeNull();
    expect(restartBannerText({ server: fine, run: { ...fine, updated_at: "" } })).toBeNull();
    expect(restartBannerText(null)).toBeNull();
  });
});
