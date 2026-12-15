import { describe, expect, it } from "vitest";
import { setFlag } from "../src/flags.js";
import { newJob } from "../src/store/types.js";

describe("queued_reason default", () => {
  it("AC-11 newJob() sets queued_reason to null", () => {
    setFlag("factory_activity", true);
    const job = newJob("p1", 7, "2026-03-01T10:00:00.000Z");
    expect(job).toHaveProperty("queued_reason", null);
  });

  it("newJob() has no queued_reason while factory_activity is off", () => {
    const job = newJob("p1", 7, "2026-03-01T10:00:00.000Z");
    expect(Object.hasOwn(job, "queued_reason")).toBe(false);
  });
});
