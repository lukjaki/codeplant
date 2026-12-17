import { describe, expect, it } from "vitest";
import type { JobInfo } from "../desktop/src/jobs.js";
import { createNotificationRule } from "../desktop/src/notify.js";
import { DEFAULT_SETTINGS, type Settings } from "../desktop/src/settings.js";
import { FakeClock } from "./desktop-fakes.js";

const HOUR = 60 * 60 * 1000;

const job = (id: string, state: string, project_id = "alpha", ticket_number = 7): JobInfo => ({ id, project_id, ticket_number, state });

function setup(overrides: Partial<Settings> = {}) {
  const clock = new FakeClock(1_000_000);
  const settings: Settings = { ...DEFAULT_SETTINGS, ...overrides };
  const rule = createNotificationRule({ clock, settings: () => settings });
  return { clock, settings, rule };
}

describe("desktop notification rule", () => {
  it("matches the floor for reviews and escalations and distinguishes consecutive decisions", () => {
    const { rule } = setup();
    rule.process([]);
    const jobs = [job("a", "in_review"), job("b", "escalated"), job("c", "queued_for_merge")];
    expect(rule.process(jobs).waiting).toBe(2);
    expect(rule.process(jobs).notifications).toEqual([]);
    expect(rule.process([job("a", "awaiting_release")]).notifications.map((n) => n.jobId)).toEqual(["a"]);
  });

  it("AC-8 emits exactly one notification when a job moves into awaiting_*, with sound when sound is on", () => {
    const { rule } = setup({ notify: true, sound: true });
    expect(rule.process([job("j1", "planning"), job("j2", "implementing")]).notifications).toEqual([]);
    const r = rule.process([job("j1", "awaiting_plan_approval"), job("j2", "implementing")]);
    expect(r.waiting).toBe(1);
    expect(r.notifications).toHaveLength(1);
    expect(r.notifications[0]).toMatchObject({ jobId: "j1", projectId: "alpha", ticketNumber: 7, kind: "waiting", sound: true });
    expect(r.notifications[0]?.title).toContain("alpha #7");
  });

  it("AC-8 emits the notification without sound when sound is off", () => {
    const { rule } = setup({ notify: true, sound: false });
    rule.process([job("j1", "grilling")]);
    const r = rule.process([job("j1", "awaiting_reply")]);
    expect(r.notifications).toHaveLength(1);
    expect(r.notifications[0]?.sound).toBe(false);
  });

  it("AC-8 emits no second notification while the job stays waiting", () => {
    const { rule, clock } = setup();
    rule.process([]);
    expect(rule.process([job("j1", "awaiting_reply")]).notifications).toHaveLength(1);
    clock.time += HOUR;
    expect(rule.process([job("j1", "awaiting_reply")]).notifications).toEqual([]);
    expect(rule.process([job("j1", "awaiting_reply")]).notifications).toEqual([]);
  });

  it("AC-9 emits no notification for jobs that already wait in the first list", () => {
    const { rule } = setup();
    const r = rule.process([job("j1", "awaiting_reply"), job("j2", "awaiting_release", "beta", 3), job("j3", "implementing")]);
    expect(r.notifications).toEqual([]);
    expect(r.waiting).toBe(2);
    expect(rule.process([job("j1", "awaiting_reply"), job("j2", "awaiting_release", "beta", 3)]).notifications).toEqual([]);
  });

  it("AC-10 emits no notification when notify is off, and the waiting count still updates", () => {
    const { rule, clock } = setup({ notify: false, remind: true, remindEveryHours: 4 });
    expect(rule.process([job("j1", "planning")]).waiting).toBe(0);
    const r = rule.process([job("j1", "awaiting_plan_approval"), job("j2", "awaiting_reply")]);
    expect(r.notifications).toEqual([]);
    expect(r.waiting).toBe(2);
    clock.time += 5 * HOUR;
    expect(rule.process([job("j1", "awaiting_plan_approval")]).notifications).toEqual([]);
  });

  it("AC-11 emits one reminder after 4 hours while the job still waits", () => {
    const { rule, clock } = setup({ remind: true, remindEveryHours: 4, sound: true });
    rule.process([job("j1", "implementing")]);
    expect(rule.process([job("j1", "awaiting_approval")]).notifications.map((n) => n.kind)).toEqual(["waiting"]);
    clock.time += 4 * HOUR - 1;
    expect(rule.process([job("j1", "awaiting_approval")]).notifications).toEqual([]);
    clock.time += 1;
    const r = rule.process([job("j1", "awaiting_approval")]);
    expect(r.notifications).toHaveLength(1);
    expect(r.notifications[0]).toMatchObject({ jobId: "j1", kind: "reminder", sound: true });
    expect(rule.process([job("j1", "awaiting_approval")]).notifications).toEqual([]);
    clock.time += 4 * HOUR;
    expect(rule.process([job("j1", "awaiting_approval")]).notifications.map((n) => n.kind)).toEqual(["reminder"]);
  });

  it("AC-11 reminds about jobs that already waited in the first list", () => {
    const { rule, clock } = setup({ remind: true, remindEveryHours: 4 });
    expect(rule.process([job("j1", "awaiting_reply")]).notifications).toEqual([]);
    clock.time += 4 * HOUR;
    expect(rule.process([job("j1", "awaiting_reply")]).notifications.map((n) => n.kind)).toEqual(["reminder"]);
  });

  it("AC-11 emits no reminder when reminders are off", () => {
    const { rule, clock } = setup({ remind: false, remindEveryHours: 4 });
    rule.process([]);
    rule.process([job("j1", "awaiting_reply")]);
    clock.time += 10 * HOUR;
    expect(rule.process([job("j1", "awaiting_reply")]).notifications).toEqual([]);
  });

  it("AC-11 emits no reminder when the job left the waiting state", () => {
    const { rule, clock } = setup({ remind: true, remindEveryHours: 4 });
    rule.process([]);
    rule.process([job("j1", "awaiting_reply")]);
    clock.time += 2 * HOUR;
    expect(rule.process([job("j1", "grilling")]).notifications).toEqual([]);
    clock.time += 2 * HOUR;
    expect(rule.process([job("j1", "grilling")]).notifications).toEqual([]);
    clock.time += 4 * HOUR;
    expect(rule.process([]).notifications).toEqual([]);
  });
});
