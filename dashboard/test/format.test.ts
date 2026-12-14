import { describe, expect, it } from "vitest";
import { duration, num, pct, ticketUrl, usd } from "../src/format.ts";

describe("format", () => {
  it("renders nulls as an em dash", () => {
    expect(pct(null)).toBe("—");
    expect(num(null)).toBe("—");
    expect(usd(null)).toBe("—");
    expect(duration(null)).toBe("—");
  });
  it("formats values", () => {
    expect(pct(0.125)).toBe("12.5%");
    expect(num(2.345, 2)).toBe("2.35");
    expect(duration(2500)).toBe("2.5 s");
    expect(duration(5 * 60_000)).toBe("5.0 min");
  });
  it("builds forge ticket links", () => {
    expect(ticketUrl({ id: "a", repo: "acme/web", forge: "github" }, 7)).toBe("https://github.com/acme/web/issues/7");
    expect(ticketUrl({ id: "b", repo: "grp/api", forge: "gitlab" }, 3)).toBe("https://gitlab.com/grp/api/-/issues/3");
    expect(ticketUrl({ id: "c", repo: "https://git.example.com/x/y/", forge: "gitlab" }, 1)).toBe("https://git.example.com/x/y/-/issues/1");
    expect(ticketUrl(undefined, 1)).toBeNull();
  });
});
