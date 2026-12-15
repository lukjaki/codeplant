import { describe, expect, it } from "vitest";
import { JOB_STATES as DASHBOARD_STATES } from "../dashboard/src/types.js";
import { JOB_STATES } from "../src/store/types.js";

// The dashboard keeps its own copy of the wire types. A state the engine can produce but the
// dashboard does not know breaks the whole page (awaiting_release did, in the pilot).
describe("dashboard wire types", () => {
  it("know every job state the engine has", () => {
    expect([...DASHBOARD_STATES].sort()).toEqual([...JOB_STATES].sort());
  });
});
