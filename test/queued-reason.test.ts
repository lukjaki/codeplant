import { describe, expect, it } from "vitest";
import { setFlag } from "../src/flags.js";
import { newJob } from "../src/store/types.js";

describe("queued_reason default", () => {
  it("AC-11 newJob() sets queued_reason to null", () => {
    setFlag("factory_activity", true);
    const job = newJob("p1", 7, "2026-03-01T10:00:00.000Z");
    expect(job).toHaveProperty("queued_reason", null);
  });

  it("newJob() has queued_reason null (production plan) but no activity while factory_activity is off", () => {
    const job = newJob("p1", 7, "2026-03-01T10:00:00.000Z");
    expect(job).toHaveProperty("queued_reason", null);
    expect(Object.hasOwn(job, "activity")).toBe(false);
  });
});
