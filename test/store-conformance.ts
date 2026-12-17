import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { setFlag } from "../src/flags.js";
import { type Attribution, type BaselineChangeRequest, emptyPlan, type Heartbeat, type JobPatch, type JobStore, type ProductionPlan } from "../src/store/types.js";

/**
 * Store-agnostic JobStore conformance suite. `make` must return a fresh, empty store for each
 * test (the suite closes it afterwards).
 */
export function storeConformance(name: string, make: () => Promise<JobStore>): void {
  describe(`JobStore conformance: ${name}`, () => {
    let store: JobStore;
    beforeEach(async () => {
      store = await make();
    });
    afterEach(async () => {
      await store.close();
    });

    describe("jobs", () => {
      it("creates a job with defaults and reads it back", async () => {
        const job = await store.createJob("p1", 7);
        expect(job).toMatchObject({
          id: "p1-7",
          project_id: "p1",
          ticket_number: 7,
          state: "grilling",
          depends_on: [],
          ac_ids: null,
          parent_job_id: null,
          round: 0,
          cost_usd: 0,
        });
        expect(job.created_at).toBe(job.updated_at);
        expect(await store.getJob("p1-7")).toEqual(job);
        expect(await store.getJob("nope")).toBeUndefined();
      });

      it("accepts an explicit id and initial fields", async () => {
        const job = await store.createJob("p1", 7, { id: "p1-7-a", state: "planning", depends_on: ["x"] });
        expect(job.id).toBe("p1-7-a");
        expect((await store.getJob("p1-7-a"))?.state).toBe("planning");
        expect((await store.getJob("p1-7-a"))?.depends_on).toEqual(["x"]);
      });

      it("rejects a duplicate id", async () => {
        await store.createJob("p1", 1);
        await expect(store.createJob("p1", 1)).rejects.toThrow();
      });

      it("findJobByTicket returns the parent job, not split children, and scopes by project", async () => {
        const parent = await store.createJob("p1", 5);
        await store.createJob("p1", 5, { id: "p1-5-b", parent_job_id: parent.id });
        await store.createJob("p2", 5);
        expect((await store.findJobByTicket("p1", 5))?.id).toBe(parent.id);
        expect((await store.findJobByTicket("p2", 5))?.id).toBe("p2-5");
        expect(await store.findJobByTicket("p1", 6)).toBeUndefined();
      });

      it("findJobByTicket ignores tickets that only have split children", async () => {
        await store.createJob("p1", 9, { id: "p1-9-a", parent_job_id: "elsewhere" });
        expect(await store.findJobByTicket("p1", 9)).toBeUndefined();
      });

      it("updateJob merges the patch: scalars, nulls, arrays replaced, untouched fields kept", async () => {
        await store.createJob("p1", 1, { depends_on: ["a", "b"], ac_ids: ["AC1", "AC2"], note: "n" });
        const updated = await store.updateJob("p1-1", {
          state: "implementing",
          round: 3,
          cost_usd: 1.25,
          depends_on: ["c"],
          ac_ids: null,
          note: null,
          branch: "codeplant/1",
        });
        expect(updated).toMatchObject({
          id: "p1-1",
          project_id: "p1",
          ticket_number: 1,
          state: "implementing",
          round: 3,
          cost_usd: 1.25,
          depends_on: ["c"],
          ac_ids: null,
          note: null,
          branch: "codeplant/1",
          work_type: null,
        });
        expect(await store.getJob("p1-1")).toEqual(updated);

        const again = await store.updateJob("p1-1", { depends_on: [], cost_usd: 2.5 });
        expect(again.depends_on).toEqual([]);
        expect(again.cost_usd).toBe(2.5);
        expect(again.branch).toBe("codeplant/1");
        expect(again.round).toBe(3);
      });

      it("updateJob ignores undefined values and bumps updated_at", async () => {
        const job = await store.createJob("p1", 1, { note: "keep" });
        await new Promise((r) => setTimeout(r, 5));
        const updated = await store.updateJob("p1-1", { note: undefined, round: 1 });
        expect(updated.note).toBe("keep");
        expect(updated.created_at).toBe(job.created_at);
        expect(updated.updated_at >= job.updated_at).toBe(true);
      });

      it("stores fields that only live in the document (e.g. merge_checked)", async () => {
        await store.createJob("p1", 1);
        // Cast keeps the suite compiling against contract versions with and without the field.
        const patched = await store.updateJob("p1-1", { merge_checked: "abc123" } as JobPatch);
        expect((patched as unknown as Record<string, unknown>).merge_checked).toBe("abc123");
        const read = (await store.getJob("p1-1")) as unknown as Record<string, unknown>;
        expect(read.merge_checked).toBe("abc123");
        await store.updateJob("p1-1", { merge_checked: null } as JobPatch);
        expect(((await store.getJob("p1-1")) as unknown as Record<string, unknown>).merge_checked).toBeNull();
      });

      it("updateJob throws for an unknown job", async () => {
        await expect(store.updateJob("missing", { round: 1 })).rejects.toThrow();
      });

      it("listJobs filters by project, activeOnly and states", async () => {
        await store.createJob("p1", 1);
        await store.createJob("p1", 2);
        await store.createJob("p1", 3);
        await store.createJob("p2", 1);
        await store.updateJob("p1-2", { state: "merged" });
        await store.updateJob("p1-3", { state: "awaiting_reply" });

        const ids = (jobs: { id: string }[]) => jobs.map((j) => j.id).sort();
        expect(ids(await store.listJobs())).toEqual(["p1-1", "p1-2", "p1-3", "p2-1"]);
        expect(ids(await store.listJobs({ projectId: "p1" }))).toEqual(["p1-1", "p1-2", "p1-3"]);
        expect(ids(await store.listJobs({ projectId: "p1", activeOnly: true }))).toEqual(["p1-1", "p1-3"]);
        expect(ids(await store.listJobs({ states: ["awaiting_reply", "merged"] }))).toEqual(["p1-2", "p1-3"]);
        expect(ids(await store.listJobs({ states: ["merged"], activeOnly: true }))).toEqual([]);
        expect(ids(await store.listJobs({ projectId: "p2", states: ["grilling"] }))).toEqual(["p2-1"]);
        expect(await store.listJobs({ projectId: "none" })).toEqual([]);
      });

      it("listJobs returns jobs in creation order", async () => {
        await store.createJob("p1", 3);
        await new Promise((r) => setTimeout(r, 2));
        await store.createJob("p1", 1);
        await new Promise((r) => setTimeout(r, 2));
        await store.createJob("p1", 2);
        expect((await store.listJobs()).map((j) => j.id)).toEqual(["p1-3", "p1-1", "p1-2"]);
      });
    });

    describe("events", () => {
      it("appends events with increasing seq and the job's project", async () => {
        await store.createJob("p1", 1);
        await store.createJob("p2", 1);
        const e1 = await store.appendEvent("p1-1", "created", { a: 1 });
        const e2 = await store.appendEvent("p2-1", "created");
        const e3 = await store.appendEvent("p1-1", "state", { from: "grilling", to: "planning", nested: { x: [1, 2] } });
        expect(typeof e1.seq).toBe("number");
        expect(e2.seq).toBeGreaterThan(e1.seq);
        expect(e3.seq).toBeGreaterThan(e2.seq);
        expect(e1).toMatchObject({ job_id: "p1-1", project_id: "p1", type: "created", data: { a: 1 } });
        expect(e2).toMatchObject({ project_id: "p2", data: {} });
        expect(Number.isNaN(Date.parse(e1.ts))).toBe(false);

        const listed = await store.listEvents("p1-1");
        expect(listed).toEqual([e1, e3]);
        expect(await store.listEvents("nobody")).toEqual([]);
      });

      it("listAllEvents pages by afterSeq and limit and filters by project", async () => {
        await store.createJob("p1", 1);
        await store.createJob("p2", 1);
        const all = [];
        for (let i = 0; i < 6; i++) all.push(await store.appendEvent(i % 2 === 0 ? "p1-1" : "p2-1", "tick", { i }));

        expect(await store.listAllEvents()).toEqual(all);
        const page1 = await store.listAllEvents({ limit: 4 });
        expect(page1).toEqual(all.slice(0, 4));
        const page2 = await store.listAllEvents({ afterSeq: page1[page1.length - 1]!.seq, limit: 4 });
        expect(page2).toEqual(all.slice(4));
        expect(await store.listAllEvents({ afterSeq: all[5]!.seq })).toEqual([]);

        const p1 = await store.listAllEvents({ projectIds: ["p1"] });
        expect(p1.map((e) => e.data.i)).toEqual([0, 2, 4]);
        const both = await store.listAllEvents({ projectIds: ["p1", "p2"], afterSeq: all[1]!.seq, limit: 2 });
        expect(both).toEqual(all.slice(2, 4));
      });
    });

    describe("baseline", () => {
      const cr = (n: number, over: Partial<BaselineChangeRequest> = {}): BaselineChangeRequest => ({
        project_id: "p1",
        number: n,
        title: `CR ${n}`,
        author: "alice",
        merged_at: `2026-01-0${n}T00:00:00.000Z`,
        head_ref: `feature/${n}`,
        is_factory: false,
        is_revert: false,
        reverts_number: null,
        ...over,
      });

      it("upserts idempotently and lists by merge time", async () => {
        await store.upsertBaseline(cr(2));
        await store.upsertBaseline(cr(1, { is_factory: true }));
        await store.upsertBaseline(cr(2));
        await store.upsertBaseline(cr(3, { is_revert: true, reverts_number: 2 }));
        await store.upsertBaseline({ ...cr(1), project_id: "p2" });

        const listed = await store.listBaseline("p1");
        expect(listed).toEqual([cr(1, { is_factory: true }), cr(2), cr(3, { is_revert: true, reverts_number: 2 })]);
        expect(await store.listBaseline("p2")).toHaveLength(1);
        expect(await store.listBaseline("p3")).toEqual([]);
      });

      it("upsert updates changed fields", async () => {
        await store.upsertBaseline(cr(1));
        await store.upsertBaseline(cr(1, { title: "renamed", is_revert: true, reverts_number: 9 }));
        expect(await store.listBaseline("p1")).toEqual([cr(1, { title: "renamed", is_revert: true, reverts_number: 9 })]);
      });
    });

    describe("attributions", () => {
      const attr = (over: Partial<Attribution> = {}): Attribution => ({
        project_id: "p1",
        source: "ticket#40",
        kind: "defect",
        change_request: 12,
        introducing_sha: "abc123",
        is_factory: true,
        cause: null,
        status: "proposed",
        confirmed_by: null,
        created_at: "2026-02-01T00:00:00.000Z",
        ...over,
      });

      it("keys by (project, source): a re-attribution replaces change request and fields", async () => {
        await store.upsertAttribution(attr());
        await store.upsertAttribution(attr({ change_request: 13, introducing_sha: "def456" }));
        expect(await store.listAttributions("p1")).toEqual([attr({ change_request: 13, introducing_sha: "def456" })]);
      });

      it("round-trips optional and future fields stored in the document", async () => {
        // proposal_comment_id / ticket are optional Attribution fields; cast keeps this suite
        // compiling against contract versions with and without them.
        const extended = { ...attr(), proposal_comment_id: 991, ticket: 40 } as Attribution;
        await store.upsertAttribution(extended);
        expect(await store.listAttributions("p1")).toEqual([extended]);
      });

      it("upserts by (project, source) and lists per project", async () => {
        await store.upsertAttribution(attr());
        await store.upsertAttribution(attr({ source: "cr#50", kind: "revert", created_at: "2026-02-02T00:00:00.000Z" }));
        await store.upsertAttribution(attr({ project_id: "p2" }));
        expect(await store.listAttributions("p1")).toEqual([
          attr(),
          attr({ source: "cr#50", kind: "revert", created_at: "2026-02-02T00:00:00.000Z" }),
        ]);

        await store.upsertAttribution(attr({ status: "confirmed", cause: "test-gap", confirmed_by: "bob" }));
        const after = await store.listAttributions("p1");
        expect(after).toHaveLength(2);
        expect(after[0]).toEqual(attr({ status: "confirmed", cause: "test-gap", confirmed_by: "bob" }));
        expect(await store.listAttributions("p2")).toEqual([attr({ project_id: "p2" })]);
        expect(await store.listAttributions("p3")).toEqual([]);
      });
    });

    describe("heartbeats", () => {
      const hb = (over: Partial<Heartbeat> = {}): Heartbeat => ({
        host: "host-a",
        pid: 100,
        written_at: "2026-03-01T10:00:00.000Z",
        last_tick_at: null,
        poll_interval_seconds: 30,
        jobs: [],
        ...over,
      });

      it("AC-1 heartbeats are keyed by host and pid, and a rewrite replaces only its own record", async () => {
        setFlag("factory_activity", true);
        const other = hb({ host: "host-b", pid: 100 });
        await store.writeHeartbeat(hb());
        await store.writeHeartbeat(other);
        await store.writeHeartbeat(hb({ pid: 200 }));
        const rewritten = hb({
          written_at: "2026-03-01T10:00:30.000Z",
          last_tick_at: "2026-03-01T10:00:29.000Z",
          jobs: [{ job_id: "p1-7", station: "implement", started_at: "2026-03-01T10:00:05.000Z" }],
        });
        await store.writeHeartbeat(rewritten);
        expect(await store.listHeartbeats()).toEqual([rewritten, hb({ pid: 200 }), other]);
      });

      it("heartbeat methods do nothing while factory_activity is off", async () => {
        await store.writeHeartbeat(hb());
        expect(await store.listHeartbeats()).toEqual([]);
        setFlag("factory_activity", true);
        expect(await store.listHeartbeats()).toEqual([]);
      });
    });

    describe("queued_reason", () => {
      it("AC-11 createJob stores queued_reason as null", async () => {
        setFlag("factory_activity", true);
        const job = await store.createJob("p1", 7);
        expect(job.queued_reason).toBeNull();
        expect((await store.getJob("p1-7"))?.queued_reason).toBeNull();
      });
    });

    describe("production plan", () => {
      it("AC-3 saves and reads back the order, pins and window", async () => {
        setFlag("production_plan", true);
        expect(await store.getPlan("p1")).toEqual(emptyPlan("p1"));
        const plan: ProductionPlan = {
          project_id: "p1",
          order: ["p1-2", "p1-1"],
          pins: { "p1-1": "2026-03-02T01:00:00.000Z" },
          window: { start: "22:00", end: "06:00" },
          override: { start: "2026-03-01T14:00:00.000Z", end: "2026-03-02T05:00:00.000Z" },
          moved: [],
          updated_at: "2026-03-01T14:00:00.000Z",
        };
        await store.savePlan(plan);
        await store.savePlan({ ...emptyPlan("p2"), order: ["p2-1"] });
        expect(await store.getPlan("p1")).toEqual(plan);
        await store.savePlan({ ...plan, order: ["p1-1"], window: null });
        expect(await store.getPlan("p1")).toEqual({ ...plan, order: ["p1-1"], window: null });
        expect((await store.getPlan("p2")).order).toEqual(["p2-1"]);
      });

      it("AC-3 saves a partial plan given with a project id and replaces the stored plan", async () => {
        setFlag("production_plan", true);
        await store.savePlan("p1", {
          order: ["p1-2", "p1-1"],
          pins: { "p1-1": "2026-03-02T01:00:00.000Z" },
          window: { start: "22:00", end: "06:00" },
        });
        expect(await store.getPlan("p1")).toEqual({
          ...emptyPlan("p1"),
          order: ["p1-2", "p1-1"],
          pins: { "p1-1": "2026-03-02T01:00:00.000Z" },
          window: { start: "22:00", end: "06:00" },
        });
        await store.savePlan("p1", { order: ["p1-1"], pins: undefined });
        expect(await store.getPlan("p1")).toEqual({ ...emptyPlan("p1"), order: ["p1-1"] });
      });

      it("AC-31 a saved plan with backlog placements reads back the same", async () => {
        setFlag("production_plan", true);
        const backlog = [
          { ticket: 9, before: "p1-1", by: "alice", at: "2026-03-01T14:00:00.000Z" },
          { ticket: 10, before: null, by: "bob", at: "2026-03-01T15:00:00.000Z" },
        ];
        await store.savePlan({ ...emptyPlan("p1"), order: ["p1-1"], backlog });
        expect((await store.getPlan("p1")).backlog).toEqual(backlog);
      });
    });
  });
}
