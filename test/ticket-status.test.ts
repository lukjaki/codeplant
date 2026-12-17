import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Ctx } from "../src/engine/ctx.js";
import { Engine } from "../src/engine/engine.js";
import { handleChangeRequest } from "../src/engine/human.js";
import { mergeQueuePass } from "../src/engine/merge-queue.js";
import { setFlag } from "../src/flags.js";
import { STATUS_LABELS, statusLabel, syncTicketStatus } from "../src/engine/ticket-status.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { JOB_STATES, type Job, type JobPatch, type JobState, type JobStore } from "../src/store/types.js";
import { git } from "../src/util/exec.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir, writeFiles } from "./helpers.js";

const ROUND = `---
contract: codeplant/0.1
round: 1
self_answered: []
questions:
  - id: Q1
    title: Number types
    body: Should multiply accept floats as well as integers?
    recommended: Accept any number.
---
`;

const statusLabels = (labels: string[]) => labels.filter((l) => l.startsWith("codeplant:"));

describe("ticket status labels", () => {
  let forge: FakeForge;
  let store: JobStore;
  let local: string;
  let root: string;

  beforeEach(async () => {
    root = tempDir();
    let origin: string;
    ({ origin, local } = await makeRepo(root, SAMPLE_REPO));
    forge = new FakeForge("acme/app", origin);
    store = new SqliteStore(":memory:");
  });

  function config() {
    return parseConfig({
      data_dir: join(root, "data"),
      projects: [
        {
          id: "app",
          forge: "github",
          repo: "acme/app",
          local_path: local,
          trigger_allowlist: ["alice"],
          approvers: ["alice"],
          holdout: { enabled: false },
          review: { lenses: ["spec"] },
          limits: { station_retries: 1, repair_retries: 3 },
        },
      ],
    });
  }

  function engine(driver: ScriptedDriver) {
    return new Engine({ config: config(), store, forge: () => forge, driver: () => driver });
  }

  function ctx() {
    return new Ctx({ config: config(), store, forge: () => forge, driver: () => new ScriptedDriver({}) });
  }

  async function job(state: JobState, patch: JobPatch & { id?: string } = {}, ticket = 1): Promise<Job> {
    if (!forge.tickets.has(ticket)) forge.addTicket(ticket, "Add multiply", "We need multiply.", "alice");
    return store.createJob("app", ticket, { state, ...patch });
  }

  const labelsOf = (ticket = 1) => statusLabels(forge.tickets.get(ticket)!.labels);
  const ticketEvents = async (id: string) => (await store.listEvents(id)).filter((ev) => ev.type === "ticket_status");

  it("AC-1 labels the ticket codeplant:grilling when the job transitions to grilling", async () => {
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    let labelsWhileGrilling: string[] | null = null;
    const driver = new ScriptedDriver({
      grill: (ctx) => {
        labelsWhileGrilling = [...forge.tickets.get(1)!.labels];
        ctx.write(".codeplant/out/round.md", ROUND);
      },
    });
    const e = engine(driver);
    await e.runUntilIdle();

    expect(labelsWhileGrilling, "grill station never ran").not.toBeNull();
    expect(statusLabels(labelsWhileGrilling!), "status labels while the job is grilling").toEqual(["codeplant:grilling"]);
    // awaiting_reply also maps to codeplant:grilling (D2): still exactly one status label.
    expect((await store.getJob("app-1"))?.state).toBe("awaiting_reply");
    expect(statusLabels(forge.tickets.get(1)!.labels), "status labels while awaiting a reply").toEqual(["codeplant:grilling"]);
    // The trigger label stays.
    expect(forge.tickets.get(1)!.labels).toContain("codeplant");
  });

  it("AC-2 swaps codeplant:grilling for codeplant:awaiting-approval", async () => {
    const j = await job("grilling");
    forge.tickets.get(1)!.labels.push("codeplant:grilling");
    await ctx().transition(j, "awaiting_approval");
    expect(labelsOf()).toEqual(["codeplant:awaiting-approval"]);
    expect(forge.tickets.get(1)!.labels).toContain("codeplant");
  });

  it("AC-3 maps each of the 19 job states to exactly the D2 label", () => {
    const d2: Record<string, JobState[]> = {
      "codeplant:grilling": ["grilling", "awaiting_reply"],
      "codeplant:awaiting-approval": ["awaiting_approval", "awaiting_repro_confirmation", "awaiting_plan_approval", "awaiting_release"],
      "codeplant:in-progress": ["reproducing", "planning", "implementing", "verifying", "reviewing", "shipping"],
      "codeplant:in-review": ["in_review", "queued_for_merge"],
      "codeplant:escalated": ["escalated"],
      "codeplant:done": ["merged", "done"],
    };
    expect(JOB_STATES).toHaveLength(19);
    for (const [label, states] of Object.entries(d2)) for (const s of states) expect(statusLabel(s), s).toBe(label);
    expect(statusLabel("abandoned")).toBeNull();
    expect(statusLabel("declined")).toBeNull();
    expect([...STATUS_LABELS].sort()).toEqual(Object.keys(d2).sort());
  });

  it("AC-3 leaves exactly the D2 label after a transition into each of the 19 states", async () => {
    let j = await job("grilling");
    const c = ctx();
    const order: JobState[] = [...JOB_STATES.slice(1), "grilling"];
    for (const to of order) {
      j = await c.transition(j, to);
      const want = statusLabel(to);
      expect(labelsOf(), to).toEqual(want ? [want] : []);
    }
  });

  it("AC-4 makes no label write when planning moves to implementing", async () => {
    const j = await job("planning");
    forge.tickets.get(1)!.labels.push("codeplant:in-progress");
    const writes: string[] = [];
    const add = forge.addLabels.bind(forge);
    const remove = forge.removeLabel.bind(forge);
    forge.addLabels = async (t, l) => {
      writes.push(`add ${l.join(",")}`);
      return add(t, l);
    };
    forge.removeLabel = async (t, l) => {
      writes.push(`remove ${l}`);
      return remove(t, l);
    };
    await ctx().transition(j, "implementing");
    expect(writes).toEqual([]);
    expect(labelsOf()).toEqual(["codeplant:in-progress"]);
  });

  it("AC-5 closes the ticket and labels it codeplant:done when a human merges the change request", async () => {
    forge = new FakeForge("acme/app");
    const cr = await forge.openChangeRequest({ head: "codeplant/1", base: "main", title: "Add multiply", body: "Refs #1" });
    const j = await job("in_review", { cr_number: cr.number });
    forge.cr(cr.number).state = "merged";
    expect(await handleChangeRequest(ctx(), j)).toBe(true);
    expect((await store.getJob(j.id))?.state).toBe("merged");
    expect(forge.closedTickets).toEqual([1]);
    expect(forge.tickets.get(1)!.state).toBe("closed");
    expect(labelsOf()).toEqual(["codeplant:done"]);
  });

  it("AC-6 closes the ticket when the merge queue merges the change request", async () => {
    await git(local, "checkout", "--quiet", "-b", "codeplant/1");
    writeFiles(local, { "src/multiply.mjs": "export const multiply = (a, b) => a * b;\n" });
    await git(local, "add", "-A");
    await git(local, "-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "--quiet", "-m", "multiply");
    await git(local, "push", "--quiet", "origin", "codeplant/1");
    const head = await git(local, "rev-parse", "HEAD");
    await git(local, "checkout", "--quiet", "main");
    const cr = await forge.openChangeRequest({ head: "codeplant/1", base: "main", title: "Add multiply", body: "Refs #1" });
    await job("queued_for_merge", { cr_number: cr.number, branch: "codeplant/1", verified_head_sha: head });
    const c = ctx();
    await mergeQueuePass(c, c.project("app"));
    expect((await store.getJob("app-1"))?.state).toBe("merged");
    expect(forge.merged.map((m) => m.number)).toEqual([cr.number]);
    expect(forge.closedTickets).toEqual([1]);
  });

  it("AC-7 does not close the ticket while a split sibling is not merged", async () => {
    await job("done", { id: "app-1" });
    const a = await job("in_review", { id: "app-1-a", parent_job_id: "app-1" });
    await job("in_review", { id: "app-1-b", parent_job_id: "app-1" });
    await ctx().transition(a, "merged");
    expect(forge.closedTickets).toEqual([]);
    expect(forge.tickets.get(1)!.state).toBe("open");
  });

  it("AC-8 closes the ticket exactly once when the last split sibling merges", async () => {
    await job("done", { id: "app-1" });
    await job("merged", { id: "app-1-a", parent_job_id: "app-1" });
    const b = await job("queued_for_merge", { id: "app-1-b", parent_job_id: "app-1" });
    const c = ctx();
    const merged = await c.transition(b, "merged");
    await c.transition(merged, "merged"); // a repeat with no state change does nothing
    expect(forge.closedTickets).toEqual([1]);
  });

  it("AC-9 keeps the ticket open and removes the status label on abandoned and declined", async () => {
    const c = ctx();
    for (const [n, to] of [[1, "abandoned"], [2, "declined"]] as const) {
      const j = await job("in_review", {}, n);
      forge.tickets.get(n)!.labels.push("codeplant:in-review");
      await c.transition(j, to);
      expect(labelsOf(n), to).toEqual([]);
      expect(forge.tickets.get(n)!.labels, to).toContain("codeplant");
      expect(forge.tickets.get(n)!.state, to).toBe("open");
    }
    expect(forge.closedTickets).toEqual([]);
  });

  it("AC-10 records a ticket_status event and keeps the new state when addLabels, removeLabel or closeTicket throws", async () => {
    forge.addLabels = async () => {
      throw new Error("add: missing permission");
    };
    forge.removeLabel = async () => {
      throw new Error("remove: rate limited");
    };
    forge.closeTicket = async () => {
      throw new Error("close: forbidden");
    };
    const j = await job("shipping");
    forge.tickets.get(1)!.labels.push("codeplant:in-progress");
    const c = ctx();
    const reviewed = await c.transition(j, "in_review");
    expect(reviewed.state).toBe("in_review");
    const merged = await c.transition(reviewed, "merged");
    expect((await store.getJob(merged.id))?.state).toBe("merged");
    const errors = (await ticketEvents(j.id)).map((ev) => String(ev.data.error));
    expect(errors).toEqual(expect.arrayContaining(["add: missing permission", "remove: rate limited", "close: forbidden"]));
    expect((await store.listEvents(j.id)).some((ev) => ev.type === "escalated")).toBe(false);
  });

  it("AC-7 a part job with a sub-issue puts its status label on the sub-issue and leaves the parent labels unchanged", async () => {
    setFlag("sub_issues", true);
    await job("done", { id: "app-1" });
    forge.tickets.get(1)!.labels.push("codeplant:done");
    forge.addTicket(2, "Add multiply (part a)", "Part a.", null);
    const before = [...forge.tickets.get(1)!.labels];
    const a = await job("planning", { id: "app-1-a", parent_job_id: "app-1", sub_issue: 2 });
    await ctx().transition(a, "in_review");
    expect(labelsOf(2)).toEqual(["codeplant:in-review"]);
    expect(forge.tickets.get(1)!.labels).toEqual(before);
  });

  it("AC-18 a part job with no sub-issue puts its status label on the parent ticket", async () => {
    setFlag("sub_issues", true);
    await job("done", { id: "app-1" });
    const a = await job("planning", { id: "app-1-a", parent_job_id: "app-1" });
    await ctx().transition(a, "in_review");
    expect(labelsOf(1)).toEqual(["codeplant:in-review"]);
  });

  it("AC-5 an approved part that waits for its dependencies shows codeplant:in-progress on its sub-issue", async () => {
    setFlag("sub_issues", true);
    await job("done", { id: "app-1" });
    forge.addTicket(2, "Add multiply (part a)", "Part a.", null);
    forge.addTicket(3, "Add multiply (part b)", "Part b.", null);
    const c = ctx();
    const a = await job("planning", { id: "app-1-a", parent_job_id: "app-1", sub_issue: 2 });
    const b = await job("planning", { id: "app-1-b", parent_job_id: "app-1", sub_issue: 3, depends_on: ["app-1-a"] });
    await c.transition(a, "awaiting_plan_approval");
    const waiting = await c.transition(b, "awaiting_plan_approval");
    expect(labelsOf(3)).toEqual(["codeplant:awaiting-approval"]);
    const approved = await store.updateJob(waiting.id, { plan_approved: true });
    await syncTicketStatus(c, approved, approved.state);
    expect(labelsOf(3)).toEqual(["codeplant:in-progress"]);
    expect(labelsOf(2)).toEqual(["codeplant:awaiting-approval"]);
  });
  it("AC-14 syncTicketStatus closes the sub-issue of a merged part and leaves the parent open while a sibling is open", async () => {
    setFlag("sub_issues", true);
    await job("done", { id: "app-1" });
    forge.addTicket(2, "Add multiply (part a)", "Part a.", null);
    forge.addTicket(3, "Add multiply (part b)", "Part b.", null);
    const a = await job("queued_for_merge", { id: "app-1-a", parent_job_id: "app-1", sub_issue: 2 });
    await job("in_review", { id: "app-1-b", parent_job_id: "app-1", sub_issue: 3 });
    await ctx().transition(a, "merged");
    expect(forge.closedTickets).toEqual([2]);
    expect(forge.tickets.get(1)!.state).toBe("open");
    expect(forge.tickets.get(3)!.state).toBe("open");
  });
});
