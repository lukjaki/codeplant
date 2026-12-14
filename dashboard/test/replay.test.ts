import { beforeEach, describe, expect, it } from "vitest";
import { advance, foldAll, foldEvent, indexAtTime, startCursor } from "../src/replay.ts";
import { ev, resetSeq, st } from "./helpers.ts";

beforeEach(resetSeq);

function script() {
  return [
    ev("acme-7", "intake", { ticket: 7, triggeredBy: "label" }),
    st("acme-7", "grilling", "awaiting_approval"),
    st("acme-7", "awaiting_approval", "planning"),
    ev("acme-7", "agent_run", { station: "plan", costUsd: 0.5 }),
    st("acme-7", "planning", "implementing"),
    st("acme-7", "implementing", "verifying"),
    ev("acme-7", "verify", { result: "fail", checks: [] }),
    st("acme-7", "verifying", "implementing"),
    ev("acme-7", "agent_run", { station: "implement", costUsd: 1.25 }),
    st("acme-7", "implementing", "verifying"),
    st("acme-7", "verifying", "escalated"),
    ev("acme-7", "escalated", { reason: "flaky check", details: "", resume: "verifying" }),
  ];
}

describe("replay folding", () => {
  it("derives job summaries from events", () => {
    const { summaries, floor } = foldAll(script());
    const j = summaries["acme-7"]!;
    expect(j.ticket_number).toBe(7);
    expect(j.state).toBe("escalated");
    expect(j.cost_usd).toBe(1.75);
    expect(j.repair_attempts).toBe(1);
    expect(j.escalation_reason).toBe("flaky check");
    expect(floor.crates["acme-7"]).toMatchObject({ station: "verify", status: "escalated", inBay: true });
    expect(floor.lastSeq).toBe(12);
  });

  it("matches the live reducer when the snapshot is derived", () => {
    const events = script();
    const mid = advance(startCursor(), events, 8);
    expect(mid.floor.crates["acme-7"]!.move).toMatchObject({ from: "verify", to: "implement", direction: "backward" });
    expect(mid.index).toBe(8);
  });

  it("advance is incremental and rewinds when seeking backwards", () => {
    const events = script();
    const a = advance(startCursor(), events, 5);
    const b = advance(a, events, 12);
    expect(b).toEqual(foldAll(events));
    const back = advance(b, events, 3);
    expect(back.index).toBe(3);
    expect(back.summaries["acme-7"]!.state).toBe("planning");
  });

  it("split creates child summaries linked to the parent", () => {
    const events = [ev("p-1", "intake", { ticket: { number: 1 } }), ev("p-1", "split", { children: ["p-1-a", "p-1-b"] })];
    const s = events.reduce(foldEvent, {});
    expect(s["p-1-a"]).toMatchObject({ parent_job_id: "p-1", ticket_number: 1 });
    expect(foldAll(events).floor.crates["p-1"]!.status).toBe("forked");
  });

  it("indexAtTime binary-searches timestamps", () => {
    const events = script(); // ts = 1s, 2s, ... 12s
    const t0 = Date.parse(events[0]!.ts);
    expect(indexAtTime(events, t0 - 1)).toBe(0);
    expect(indexAtTime(events, t0)).toBe(1);
    expect(indexAtTime(events, t0 + 4500)).toBe(5);
    expect(indexAtTime(events, t0 + 1e9)).toBe(12);
  });
});
