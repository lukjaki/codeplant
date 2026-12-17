import { describe, expect, it } from "vitest";
import { newJob } from "../src/store/types.js";

describe("queued_reason default", () => {
  it("AC-11 newJob() sets queued_reason to null", () => {
    const job = newJob("p1", 7, "2026-03-01T10:00:00.000Z");
    expect(job).toHaveProperty("queued_reason", null);
  });
});
