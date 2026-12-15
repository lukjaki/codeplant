import { execFileSync } from "node:child_process";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { handleTicketComments } from "../src/engine/human.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

describe("ticket restart after an ended job", () => {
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

  it("AC-1 restarts a ticket whose only job is abandoned and keeps the old job and its events", async () => {
    const cfg = config();
    const project = cfg.projects[0]!;
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    const old = await store.createJob("app", 1, { state: "abandoned" });
    await store.appendEvent(old.id, "intake", { triggeredBy: "alice" });
    await store.appendEvent(old.id, "abandoned", { by: "alice" });
    const oldEvents = await store.listEvents(old.id);

    const engine = new Engine({ config: cfg, store, forge: () => forge, driver: () => new ScriptedDriver({}) });
    await engine.intakeTicket(project, 1, "alice");

    const restarted = await store.getJob("app-1-2");
    expect(restarted?.state, "restart job app-1-2 must exist in grilling").toBe("grilling");
    const kept = await store.getJob("app-1");
    expect(kept?.state).toBe("abandoned");
    expect(await store.listEvents("app-1")).toEqual(oldEvents);
  });
  function engineFor(driver = new ScriptedDriver({})) {
    const cfg = config();
    return { engine: new Engine({ config: cfg, store, forge: () => forge, driver: () => driver }), project: cfg.projects[0]! };
  }

  const rev = (ref: string) => execFileSync("git", ["rev-parse", ref], { cwd: local, encoding: "utf8" }).trim();

  it("AC-2 restarts a ticket whose only job is declined", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "Add multiply", "We need multiply.", "alice");
    await store.createJob("app", 1, { state: "declined" });
    await engine.intakeTicket(project, 1, "alice");
    expect((await store.getJob("app-1-2"))?.state).toBe("grilling");
  });

  it("AC-3 does not restart a ticket whose job is merged, or done with no child jobs", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    forge.addTicket(2, "Two", "body", "alice");
    forge.addTicket(3, "Three", "body", "alice");
    await store.createJob("app", 1, { state: "merged" });
    await store.createJob("app", 2, { state: "done" });
    await store.createJob("app", 3, { state: "abandoned" });
    expect(await engine.intakeTicket(project, 1, "alice")).toBeNull();
    expect(await engine.intakeTicket(project, 2, "alice")).toBeNull();
    // Control: the same trigger restarts an abandoned ticket, so the refusals above come from the state check.
    expect((await engine.intakeTicket(project, 3, "alice"))?.id).toBe("app-3-2");
    expect((await store.listJobs()).map((j) => j.id).sort()).toEqual(["app-1", "app-2", "app-3", "app-3-2"]);
  });

  it("AC-4 creates no job and leaves the job unchanged for a ticket whose job is grilling or escalated", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    forge.addTicket(2, "Two", "body", "alice");
    const grilling = await store.createJob("app", 1, { state: "grilling" });
    const escalated = await store.createJob("app", 2, { state: "escalated", resume_state: "planning" });
    expect(await engine.intakeTicket(project, 1, "alice")).toBeNull();
    expect(await engine.intakeTicket(project, 2, "alice")).toBeNull();
    expect(await store.listJobs()).toHaveLength(2);
    expect(await store.getJob("app-1")).toEqual(grilling);
    expect(await store.getJob("app-2")).toEqual(escalated);
  });

  it("AC-5 does not restart for a trigger from a user who is not on trigger_allowlist", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    await store.createJob("app", 1, { state: "abandoned" });
    expect(await engine.intakeTicket(project, 1, "mallory")).toBeNull();
    expect(await engine.intakeTicket(project, 1, null)).toBeNull();
    expect(await store.listJobs()).toHaveLength(1);
    // Control: a user on trigger_allowlist restarts the same ticket, so the refusals above come from the allowlist check.
    expect((await engine.intakeTicket(project, 1, "alice"))?.id).toBe("app-1-2");
  });

  it("AC-6 an old trigger label on an abandoned ticket creates no job over two polling runs", async () => {
    const { engine } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    forge.relabel(1, "alice", "2026-01-01T00:00:00.000Z");
    await store.createJob("app", 1, { state: "abandoned" });
    await engine.tick();
    await engine.tick();
    expect((await store.listJobs()).map((j) => j.id)).toEqual(["app-1"]);
  });

  it("AC-7 a trigger label applied again after the job ended creates exactly one job app-1-2 over two polling runs", async () => {
    const { engine } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    await store.createJob("app", 1, { state: "abandoned" });
    forge.relabel(1, "alice", new Date(Date.now() + 60_000).toISOString());
    await engine.tick();
    await engine.tick();
    expect((await store.listJobs()).map((j) => j.id).sort()).toEqual(["app-1", "app-1-2"]);
  });

  it("AC-8 restart job workspace uses branch codeplant/1-2 and a new worktree path, and branch codeplant/1 keeps its commit", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    const old = await store.createJob("app", 1, { state: "grilling" });
    const oldWs = await engine.ctx.workspace(old);
    expect(oldWs.branch).toBe("codeplant/1");
    const oldSha = rev("codeplant/1");
    await store.updateJob(old.id, { state: "abandoned" });

    const job = await engine.intakeTicket(project, 1, "alice");
    const ws = await engine.ctx.workspace(job!);
    expect(ws.branch).toBe("codeplant/1-2");
    expect(ws.path).not.toBe(oldWs.path);
    expect(rev("codeplant/1")).toBe(oldSha);
  });

  it("AC-9 old /abandon and /approve-spec comments do not affect the restart job, and last_comment_id equals the latest comment id at restart time", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    forge.comment(1, "alice", "/approve-spec");
    const latest = forge.comment(1, "alice", "/abandon");
    await store.createJob("app", 1, { state: "abandoned" });

    const job = await engine.intakeTicket(project, 1, "alice");
    expect(job?.last_comment_id).toBe(latest);
    await store.updateJob(job!.id, { state: "awaiting_approval", spec_hash: "h1" });
    await handleTicketComments(engine.ctx, (await store.getJob(job!.id))!);
    const after = await store.getJob(job!.id);
    expect(after?.state).toBe("awaiting_approval");
    expect(after?.approved_spec_hash).toBeNull();
  });

  it("AC-10 Grill brief of a restarted job has the ticket body and the new reply, and not the old round comment or old reply", async () => {
    let brief = "";
    const { engine, project } = engineFor(new ScriptedDriver({ grill: (c) => void (brief = c.brief) }));
    forge.addTicket(1, "Add multiply", "TICKET-BODY-TEXT", "alice");
    forge.comment(1, "codeplant", "OLD-ROUND-QUESTION\n\n<!-- codeplant -->");
    forge.comment(1, "alice", "OLD-REPLY-TEXT");
    await store.createJob("app", 1, { state: "abandoned" });
    await engine.intakeTicket(project, 1, "alice");
    forge.comment(1, "alice", "NEW-REPLY-TEXT");
    await engine.tick();
    expect(brief).toContain("TICKET-BODY-TEXT");
    expect(brief).toContain("NEW-REPLY-TEXT");
    expect(brief).not.toContain("OLD-ROUND-QUESTION");
    expect(brief).not.toContain("OLD-REPLY-TEXT");
  });

  it("AC-10 Grill of a job stored without comment_floor still sees the replies", async () => {
    let brief = "";
    const { engine, project } = engineFor(new ScriptedDriver({ grill: (c) => void (brief = c.brief) }));
    forge.addTicket(1, "Add multiply", "TICKET-BODY-TEXT", "alice");
    await engine.intakeTicket(project, 1, "alice");
    const job = (await store.listJobs({ projectId: "app" }))[0]!;
    // A job document written before comment_floor existed has no such field.
    const db = (store as unknown as { db: { exec(sql: string): void } }).db;
    db.exec("UPDATE jobs SET doc = json_remove(doc, '$.comment_floor')");
    expect((await store.getJob(job.id))?.comment_floor).toBeUndefined();
    forge.comment(1, "alice", "LEGACY-REPLY-TEXT");
    await engine.tick();
    expect(brief).toContain("LEGACY-REPLY-TEXT");
  });

  it("AC-11 restart posts one comment that names app-1-2 and ends with the codeplant marker", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    await store.createJob("app", 1, { state: "abandoned" });
    await engine.intakeTicket(project, 1, "alice");
    const posted = forge.commentsOn(1);
    expect(posted).toHaveLength(1);
    expect(posted[0]!.body).toContain("app-1-2");
    expect(posted[0]!.body.trimEnd().endsWith("<!-- codeplant -->")).toBe(true);
  });

  it("AC-12 restarts a split ticket whose child jobs are all abandoned or declined", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    await store.createJob("app", 1, { state: "done" });
    await store.createJob("app", 1, { id: "app-1-a", parent_job_id: "app-1", state: "abandoned" });
    await store.createJob("app", 1, { id: "app-1-b", parent_job_id: "app-1", state: "declined" });
    await engine.intakeTicket(project, 1, "alice");
    const job = await store.getJob("app-1-2");
    expect(job?.state).toBe("grilling");
    expect(job?.parent_job_id).toBeNull();
  });

  it("AC-13 does not restart a split ticket with one merged child job", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    await store.createJob("app", 1, { state: "done" });
    await store.createJob("app", 1, { id: "app-1-a", parent_job_id: "app-1", state: "merged" });
    await store.createJob("app", 1, { id: "app-1-b", parent_job_id: "app-1", state: "abandoned" });
    forge.addTicket(2, "Two", "body", "alice");
    await store.createJob("app", 2, { state: "done" });
    await store.createJob("app", 2, { id: "app-2-a", parent_job_id: "app-2", state: "abandoned" });
    await store.createJob("app", 2, { id: "app-2-b", parent_job_id: "app-2", state: "abandoned" });
    expect(await engine.intakeTicket(project, 1, "alice")).toBeNull();
    // Control: a split ticket whose child jobs are all abandoned restarts, so the refusal above comes from the merged child job.
    expect((await engine.intakeTicket(project, 2, "alice"))?.id).toBe("app-2-2");
    expect((await store.listJobs()).filter((j) => j.ticket_number === 1)).toHaveLength(3);
  });

  it("AC-14 a third top-level job gets id app-1-3 and branch codeplant/1-3", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    await store.createJob("app", 1, { state: "abandoned" });
    await store.createJob("app", 1, { id: "app-1-2", branch: "codeplant/1-2", state: "abandoned" });
    await engine.intakeTicket(project, 1, "alice");
    const job = await store.getJob("app-1-3");
    expect(job?.state).toBe("grilling");
    expect(job?.branch).toBe("codeplant/1-3");
  });

  it("AC-15 first intake creates app-1 with branch codeplant/1 and posts no restart notice", async () => {
    const { engine, project } = engineFor();
    forge.addTicket(1, "One", "body", "alice");
    const job = await engine.intakeTicket(project, 1, "alice");
    expect(job?.id).toBe("app-1");
    expect((await engine.ctx.workspace(job!)).branch).toBe("codeplant/1");
    expect(forge.commentsOn(1)).toHaveLength(0);
  });
});
