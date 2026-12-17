import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type Project } from "../src/config.js";
import type { Plan, Spec } from "../src/contract/schemas.js";
import { Engine } from "../src/engine/engine.js";
import { markMerged } from "../src/engine/human.js";
import { splitJob } from "../src/engine/stations.js";
import { setFlag } from "../src/flags.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

describe("ticket priority at intake (flag ticket_priority)", () => {
  let forge: FakeForge;
  let store: JobStore;
  let engine: Engine;
  let project: Project;

  beforeEach(async () => {
    const root = tempDir();
    const { origin, local } = await makeRepo(root, SAMPLE_REPO);
    forge = new FakeForge("acme/app", origin);
    store = new SqliteStore(":memory:");
    const cfg = parseConfig({
      data_dir: join(root, "data"),
      projects: [{ id: "app", forge: "github", repo: "acme/app", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"] }],
    });
    project = cfg.projects[0]!;
    engine = new Engine({ config: cfg, store, forge: () => forge, driver: () => new ScriptedDriver({}) });
  });

  /** One intake poll, without running any station. */
  const poll = () => (engine as unknown as { intake(p: Project): Promise<number> }).intake(project);
  const priorityOf = async (id: string) => (await store.getJob(id))?.priority;

  it("AC-1 intake of a ticket labelled codeplant:p1 gives priority p1", async () => {
    setFlag("ticket_priority", true);
    forge.addTicket(1, "One", "body", "alice", "codeplant", ["codeplant:p1"]);
    await poll();
    expect(await priorityOf("app-1")).toBe("p1");
  });

  it("AC-2 intake of a ticket with no priority label gives priority p2", async () => {
    setFlag("ticket_priority", true);
    forge.addTicket(1, "One", "body", "alice", "codeplant", ["bug"]);
    await poll();
    expect(await priorityOf("app-1")).toBe("p2");
  });

  it("AC-1 a restart job takes its priority from the ticket labels", async () => {
    setFlag("ticket_priority", true);
    forge.addTicket(1, "One", "body", "alice", "codeplant", ["codeplant:p3"]);
    await store.createJob("app", 1, { state: "abandoned", priority: "p0" });
    await engine.intakeTicket(project, 1, "alice");
    expect(await priorityOf("app-1-2")).toBe("p3");
  });

  it("AC-3 codeplant:p0 and codeplant:p2 give p0 and no comment about the labels", async () => {
    setFlag("ticket_priority", true);
    forge.addTicket(1, "One", "body", "alice", "codeplant", ["codeplant:p0", "codeplant:p2"]);
    await poll();
    expect(await priorityOf("app-1")).toBe("p0");
    expect(forge.commentsOn(1).filter((c) => c.body.includes("codeplant:p"))).toEqual([]);
  });

  it("AC-4 adding codeplant:p0 changes the job to p0 with no extra forge request for the ticket", async () => {
    setFlag("ticket_priority", true);
    forge.addTicket(1, "One", "body", "alice");
    await poll();
    expect(await priorityOf("app-1")).toBe("p2");

    forge.tickets.get(1)!.labels.push("codeplant:p0");
    const getTicket = vi.spyOn(forge, "getTicket");
    const listComments = vi.spyOn(forge, "listComments");
    await poll();
    expect(await priorityOf("app-1")).toBe("p0");
    expect(getTicket).not.toHaveBeenCalled();
    expect(listComments).not.toHaveBeenCalled();
  });

  it("AC-5 the job keeps p1 after the ticket loses the trigger label", async () => {
    setFlag("ticket_priority", true);
    forge.addTicket(1, "One", "body", "alice", "codeplant", ["codeplant:p1"]);
    await poll();
    const t = forge.tickets.get(1)!;
    t.labels = t.labels.filter((l) => l !== "codeplant");
    await poll();
    expect(await priorityOf("app-1")).toBe("p1");
  });

  it("with ticket_priority off intake sets no priority", async () => {
    forge.addTicket(1, "One", "body", "alice", "codeplant", ["codeplant:p0"]);
    await poll();
    const job = await store.getJob("app-1");
    expect(job && "priority" in job).toBe(false);
  });

  describe("split children", () => {
    const plan = { flag: "square", split: [{ acs: ["AC-1"], depends_on: [] }, { acs: ["AC-2"], depends_on: [0] }] } as unknown as Plan;
    const spec = { acceptance_criteria: [{ id: "AC-1" }, { id: "AC-2" }] } as unknown as Spec;

    async function splitParent(): Promise<void> {
      forge.addTicket(1, "Add multiply and square", "body", "alice", "codeplant", ["codeplant:p1"]);
      await poll();
      vi.spyOn(engine.ctx, "approvedSpec").mockReturnValue(spec);
      const parent = await store.updateJob("app-1", { state: "planning", work_type: "feature" });
      await splitJob(engine.ctx, parent, plan);
    }

    it("AC-6 every child job has p1 and a codeplant:p3 sub-issue label has no effect", async () => {
      setFlag("ticket_priority", true);
      setFlag("sub_issues", true);
      await splitParent();
      const subIssue = (await store.getJob("app-1-a"))!.sub_issue!;
      forge.tickets.get(subIssue)!.labels.push("codeplant:p3");
      await poll();
      expect(await priorityOf("app-1-a")).toBe("p1");
      expect(await priorityOf("app-1-b")).toBe("p1");
    });

    it("AC-6 the plain split and the flag-removal job copy the parent priority", async () => {
      setFlag("ticket_priority", true);
      await splitParent();
      expect(await priorityOf("app-1-a")).toBe("p1");
      expect(await priorityOf("app-1-b")).toBe("p1");
      await store.updateJob("app-1-a", { state: "merged" });
      await markMerged(engine.ctx, (await store.getJob("app-1-b"))!);
      expect(await priorityOf("app-1-flag")).toBe("p1");
    });

    it("with ticket_priority off split children have no priority", async () => {
      await splitParent();
      const child = await store.getJob("app-1-a");
      expect(child && "priority" in child).toBe(false);
    });
  });
});
