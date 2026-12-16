import { describe, expect, it } from "vitest";
import { COLORS, STATION_COLORS, crateColor } from "../dashboard/src/floor/art.ts";
import { alarmTiles, drawerKey, jobMenu, operationsOrder, opsNav, type DrawerState } from "../dashboard/src/ops.ts";
import type { JobState, JobSummary } from "../dashboard/src/types.ts";

const NOW = Date.parse("2026-12-16T12:00:00Z");

function job(id: string, state: JobState, minutesAgo: number, ticket = Number(id.replace(/\D/g, "")) || 1): JobSummary {
  const at = new Date(NOW - minutesAgo * 60_000).toISOString();
  return {
    id,
    project_id: "p",
    ticket_number: ticket,
    state,
    work_type: "feature",
    parent_job_id: null,
    repair_attempts: 0,
    cost_usd: 0,
    cr_url: null,
    escalation_reason: null,
    created_at: at,
    updated_at: at,
  };
}

const rgb = (c: number) => ({ r: (c >> 16) & 0xff, g: (c >> 8) & 0xff, b: c & 0xff });

describe("floor colours", () => {
  it("AC-2 crateColor gives alarm red for escalated and sodium amber for waiting", () => {
    expect(crateColor("escalated")).toBe(0xe5484d);
    expect(crateColor("waiting")).toBe(0xf2c14e);
    expect(crateColor("moving")).toBe(COLORS.crate);
    expect(crateColor("idle")).toBe(COLORS.crate);
  });

  it("AC-2 working machines use the warm lamp colour", () => {
    expect(COLORS.working).toBe(0xf4efe2);
    const { r, b } = rgb(COLORS.working);
    expect(r).toBeGreaterThan(b);
  });

  it("AC-2 no colour in COLORS or STATION_COLORS is green", () => {
    const all = [...Object.values(COLORS), ...Object.values(STATION_COLORS)];
    for (const c of all) {
      const { r, g, b } = rgb(c);
      const green = g > r + 16 && g > b + 16;
      expect(green, `#${c.toString(16).padStart(6, "0")} is green`).toBe(false);
    }
  });
});

describe("drawer keys", () => {
  const base: DrawerState = { drawerOpen: false, panelOpen: false, typing: false };

  it("AC-3 Cmd-1 and Ctrl-1 toggle the drawer, also while typing", () => {
    for (const s of [base, { ...base, drawerOpen: true }, { ...base, typing: true }]) {
      expect(drawerKey({ key: "1", meta: true }, s)).toBe("toggle");
      expect(drawerKey({ key: "1", ctrl: true }, s)).toBe("toggle");
    }
    expect(drawerKey({ key: "1" }, base)).toBe("none");
  });

  it("AC-3 plain O opens a closed drawer and does nothing when the drawer is open", () => {
    expect(drawerKey({ key: "o" }, base)).toBe("open");
    expect(drawerKey({ key: "o" }, { ...base, drawerOpen: true })).toBe("none");
    expect(drawerKey({ key: "o", alt: true }, base)).toBe("none");
  });

  it("AC-3 Esc closes the side panel first, then the drawer", () => {
    expect(drawerKey({ key: "Escape" }, { ...base, drawerOpen: true, panelOpen: true })).toBe("close-panel");
    expect(drawerKey({ key: "Escape" }, { ...base, drawerOpen: true })).toBe("close-drawer");
    expect(drawerKey({ key: "Escape" }, { ...base, panelOpen: true })).toBe("close-panel");
    expect(drawerKey({ key: "Escape" }, base)).toBe("none");
  });

  it("AC-3 plain A and Cmd-K acknowledge P1 alarms", () => {
    expect(drawerKey({ key: "a" }, base)).toBe("ack");
    expect(drawerKey({ key: "k", meta: true }, base)).toBe("ack");
    expect(drawerKey({ key: "K", ctrl: true }, { ...base, drawerOpen: true })).toBe("ack");
    expect(drawerKey({ key: "k" }, base)).toBe("none");
  });

  it("AC-3 accepts KeyboardEvent modifier fields (metaKey, ctrlKey, altKey)", () => {
    for (const s of [base, { ...base, drawerOpen: true }, { ...base, typing: true }]) {
      expect(drawerKey({ key: "1", metaKey: true }, s)).toBe("toggle");
      expect(drawerKey({ key: "1", ctrlKey: true }, s)).toBe("toggle");
      expect(drawerKey({ key: "k", metaKey: true }, s)).toBe("ack");
    }
    expect(drawerKey({ key: "o", altKey: true }, base)).toBe("none");
    expect(drawerKey({ key: "a", ctrlKey: true }, base)).toBe("none");
  });

  it("AC-3 single-letter keys do nothing while the user types in a field", () => {
    const typing = { ...base, typing: true };
    expect(drawerKey({ key: "o" }, typing)).toBe("none");
    expect(drawerKey({ key: "a" }, typing)).toBe("none");
  });
});

describe("Operations navigation", () => {
  const rows = [{ id: "a" }, { id: "b" }, { id: "c" }];

  it("AC-4 j and ArrowDown select the next row and stop at the last row", () => {
    expect(opsNav("j", rows, 0, null)).toEqual({ kind: "select", index: 1 });
    expect(opsNav("ArrowDown", rows, 1, null)).toEqual({ kind: "select", index: 2 });
    expect(opsNav("j", rows, 2, null)).toEqual({ kind: "select", index: 2 });
  });

  it("AC-4 k and ArrowUp select the previous row and stop at the first row", () => {
    expect(opsNav("k", rows, 2, null)).toEqual({ kind: "select", index: 1 });
    expect(opsNav("ArrowUp", rows, 1, null)).toEqual({ kind: "select", index: 0 });
    expect(opsNav("k", rows, 0, null)).toEqual({ kind: "select", index: 0 });
  });

  it("AC-4 Enter toggles the expanded state of the selected row", () => {
    expect(opsNav("Enter", rows, 1, null)).toEqual({ kind: "expand", expanded: "b" });
    expect(opsNav("Enter", rows, 1, "b")).toEqual({ kind: "expand", expanded: null });
    expect(opsNav("Enter", rows, 1, "a")).toEqual({ kind: "expand", expanded: "b" });
  });

  it("AC-4 o returns an open-link action for the selected job", () => {
    expect(opsNav("o", rows, 2, null)).toEqual({ kind: "open", jobId: "c" });
  });

  it("AC-4 with no rows every key does nothing", () => {
    for (const k of ["j", "k", "ArrowDown", "ArrowUp", "Enter", "o"]) expect(opsNav(k, [], 0, null)).toEqual({ kind: "none" });
  });
});

describe("Operations order", () => {
  it("AC-5 operationsOrder puts P1, P2, running, queued, done in that order and the oldest first in each priority", () => {
    const jobs = [
      job("j1", "merged", 5),
      job("j2", "queued_for_merge", 10),
      job("j3", "implementing", 3),
      job("j4", "awaiting_approval", 2),
      job("j5", "escalated", 1),
      job("j6", "implementing", 30),
      job("j7", "escalated", 40),
      job("j8", "in_review", 20),
    ];
    expect(operationsOrder(jobs).map((j) => j.id)).toEqual(["j7", "j5", "j8", "j4", "j6", "j3", "j2", "j1"]);
  });
});

describe("alarm tiles", () => {
  it("AC-6 only P1 and P2 jobs give tiles, with priority, ticket, age and acknowledged state", () => {
    const jobs = [job("j1", "escalated", 5), job("j2", "awaiting_reply", 90), job("j3", "implementing", 1), job("j4", "merged", 1)];
    const tiles = alarmTiles(jobs, new Set(), NOW);
    expect(tiles.map((t) => [t.priority, t.ticket, t.age, t.acknowledged])).toEqual([
      ["p1", 1, "5m", false],
      ["p2", 2, "1h 30m", false],
    ]);
  });

  it("AC-6 an unacknowledged P1 tile flashes and an acknowledged one does not", () => {
    const jobs = [job("j1", "escalated", 5)];
    const [before] = alarmTiles(jobs, new Set(), NOW);
    expect(before!.flashing).toBe(true);
    const [after] = alarmTiles(jobs, new Set([before!.key]), NOW);
    expect(after!.acknowledged).toBe(true);
    expect(after!.flashing).toBe(false);
  });

  it("AC-6 P2 tiles never flash", () => {
    const tiles = alarmTiles([job("j1", "awaiting_plan_approval", 5), job("j2", "in_review", 50)], new Set(), NOW);
    expect(tiles).toHaveLength(2);
    expect(tiles.every((t) => !t.flashing && !t.firstOut)).toBe(true);
  });

  it("AC-6 only the oldest unacknowledged P1 tile is FIRST OUT", () => {
    const jobs = [job("j1", "escalated", 5), job("j2", "escalated", 50), job("j3", "escalated", 20)];
    const tiles = alarmTiles(jobs, new Set(), NOW);
    expect(tiles.filter((t) => t.firstOut).map((t) => t.jobId)).toEqual(["j2"]);
    const oldest = tiles.find((t) => t.jobId === "j2")!.key;
    const next = alarmTiles(jobs, new Set([oldest]), NOW);
    expect(next.filter((t) => t.firstOut).map((t) => t.jobId)).toEqual(["j3"]);
  });

  it("AC-6 a tile is gone when its job leaves P1 or P2", () => {
    const before = alarmTiles([job("j1", "escalated", 5), job("j2", "awaiting_reply", 5)], new Set(), NOW);
    expect(before).toHaveLength(2);
    const after = alarmTiles([job("j1", "implementing", 0), job("j2", "planning", 0)], new Set(), NOW);
    expect(after).toEqual([]);
  });
});

describe("job menu", () => {
  it("AC-9 the job menu has Cancel and Replay, and both need confirmation", () => {
    const items = jobMenu(job("j7", "implementing", 5), "plan");
    expect(items.map((i) => i.action).sort()).toEqual(["cancel", "replay"]);
    for (const i of items) {
      expect(i.confirm.length).toBeGreaterThan(0);
      expect(i.confirm.endsWith("?") || i.confirm.includes("?")).toBe(true);
    }
  });

  it("AC-9 each confirmation text names the job ticket", () => {
    for (const i of jobMenu(job("j42", "implementing", 5), "verify")) expect(i.confirm).toContain("#42");
    expect(jobMenu(job("j42", "implementing", 5), "verify").find((i) => i.action === "replay")!.confirm).toContain("verify");
  });

  it("AC-9 Cancel is disabled for a job in a terminal state", () => {
    for (const s of ["done", "merged", "abandoned", "declined"] as const) {
      expect(jobMenu(job("j1", s, 5), "plan").find((i) => i.action === "cancel")!.disabled).toBe(true);
    }
    expect(jobMenu(job("j1", "implementing", 5), "plan").find((i) => i.action === "cancel")!.disabled).toBe(false);
  });
});
