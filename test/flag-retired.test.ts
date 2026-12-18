import { describe, expect, it } from "vitest";
import type { Spec } from "../src/contract/schemas.js";
import { retiredByFlagRemoval } from "../src/engine/ctx.js";

const ac = (id: string, given: string) => ({ id, given, when: "w", then: "t", verification: "automated-test", rationale: "r" });
const spec = (givens: string[]) => ({ acceptance_criteria: givens.map((g, i) => ac(`AC-${i + 1}`, g)) }) as unknown as Spec;

describe("criteria retired by a flag removal", () => {
  it("finds criteria whose given has this flag off, however it is written", () => {
    const s = spec([
      "The `factory_activity` flag is off and a job runs a station.",
      "The flag is off, stall_minutes is not set.",
      "Flag `factory_activity` is off.",
      "the factory_activity flag is off and a project has data",
      "The flag is on and a job runs.",
      "`overlap_hold` is on and factory_activity is on",
      "the notify setting is off",
    ]);
    expect(retiredByFlagRemoval(s, "factory_activity")).toEqual(["AC-1", "AC-2", "AC-3", "AC-4"]);
  });

  it("does not retire a criterion about another flag being off", () => {
    const s = spec(["`overlap_hold` is on and factory_activity is off", "`overlap_hold` is off"]);
    expect(retiredByFlagRemoval(s, "overlap_hold")).toEqual(["AC-2"]);
  });
});
