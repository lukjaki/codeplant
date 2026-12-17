import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { setFlag } from "../src/flags.js";
import { effectivePriority, labelPriority, priorityRank, skipsReviewQueue } from "../src/priority.js";
import { newJob, type Priority } from "../src/store/types.js";

const NOW = "2026-12-17T12:00:00.000Z";
const minutesAgo = (m: number) => new Date(Date.parse(NOW) - m * 60_000).toISOString();

describe("labelPriority", () => {
  it("AC-3 labelPriority gives p0 for codeplant:p0 and codeplant:p2", () => {
    expect(labelPriority(["codeplant", "codeplant:p2", "codeplant:p0"])).toBe("p0");
  });

  it("AC-2 labelPriority gives p2 without a priority label", () => {
    expect(labelPriority(["codeplant", "bug", "codeplant:planning"])).toBe("p2");
  });

  it("AC-1 labelPriority gives p1 for codeplant:p1 and p3 for codeplant:p3", () => {
    expect(labelPriority(["codeplant:p1"])).toBe("p1");
    expect(labelPriority(["codeplant:p3"])).toBe("p3");
  });
});

describe("effectivePriority", () => {
  it("AC-12 a p3 job runnable for 10 hours with aging 240 has effective priority p2", () => {
    expect(effectivePriority({ priority: "p3", runnable_since: minutesAgo(600) }, NOW, 240)).toBe("p2");
  });

  it("AC-12 aging moves a job up only after the limit and never above p0", () => {
    expect(effectivePriority({ priority: "p2", runnable_since: minutesAgo(240) }, NOW, 240)).toBe("p2");
    expect(effectivePriority({ priority: "p2", runnable_since: minutesAgo(241) }, NOW, 240)).toBe("p1");
    expect(effectivePriority({ priority: "p0", runnable_since: minutesAgo(10_000) }, NOW, 240)).toBe("p0");
    expect(effectivePriority({ priority: "p3", runnable_since: minutesAgo(10_000) }, new Date(NOW), null)).toBe("p3");
    expect(effectivePriority({}, NOW, 240)).toBe("p2");
  });
});

describe("job priority fields", () => {
  it("AC-2 newJob gives priority p2 with ticket_priority on", () => {
    setFlag("ticket_priority", true);
    const job = newJob("app", 1, NOW);
    expect(job.priority).toBe("p2");
    expect(job.runnable_since).toBe(NOW);
  });

  it("newJob has no priority field with ticket_priority off", () => {
    const job = newJob("app", 1, NOW);
    expect("priority" in job).toBe(false);
    expect("runnable_since" in job).toBe(false);
  });
});

describe("limits.priority_aging_minutes", () => {
  const config = (limits: Record<string, unknown> = {}) =>
    parseConfig({
      data_dir: "/tmp/codeplant-priority",
      projects: [{ id: "app", forge: "github", repo: "acme/app", local_path: "/tmp/app", trigger_allowlist: ["alice"], approvers: ["alice"], limits }],
    });

  it("AC-14 no priority_aging_minutes gives 240", () => {
    setFlag("ticket_priority", true);
    expect(config().projects[0]!.limits.priority_aging_minutes).toBe(240);
    expect(config({ priority_aging_minutes: 30 }).projects[0]!.limits.priority_aging_minutes).toBe(30);
    expect(config({ priority_aging_minutes: null }).projects[0]!.limits.priority_aging_minutes).toBeNull();
  });

  it("AC-14 0, -5 and 2.5 fail validation", () => {
    setFlag("ticket_priority", true);
    for (const bad of [0, -5, 2.5, "ten"]) {
      expect(() => config({ priority_aging_minutes: bad }), String(bad)).toThrow(/priority_aging_minutes/);
    }
  });

  it("with ticket_priority off the limits have no priority_aging_minutes", () => {
    expect("priority_aging_minutes" in config().projects[0]!.limits).toBe(false);
    expect("priority_aging_minutes" in config({ priority_aging_minutes: 0 }).projects[0]!.limits).toBe(false);
  });
});

describe("scheduler helpers", () => {
  it("AC-15 priorityRank orders p0 before p3", () => {
    expect(["p0", "p1", "p2", "p3"].map((p) => priorityRank(p as Priority))).toEqual([0, 1, 2, 3]);
  });

  it("AC-16 skipsReviewQueue is true for label p0 and false for an aged p1", () => {
    expect(skipsReviewQueue({ priority: "p0" })).toBe(true);
    const aged = { priority: "p1" as const, runnable_since: minutesAgo(600) };
    expect(effectivePriority(aged, NOW, 240)).toBe("p0");
    expect(skipsReviewQueue(aged)).toBe(false);
    expect(skipsReviewQueue({})).toBe(false);
  });
});
