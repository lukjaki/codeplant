import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { placeFromBacklog } from "../src/plan/order.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { emptyPlan, type ProductionPlan } from "../src/store/types.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

/** The production plan backlog (ticket #49, flag `production_plan`). */
const at = "2026-12-10T14:00:00.000Z";
const withPlacement = (order: string[], before: string | null): ProductionPlan => ({
  ...emptyPlan("app"),
  order,
  backlog: [
    { ticket: 9, before, by: "olivia", at },
    { ticket: 10, before: null, by: "olivia", at },
  ],
});

describe("placeFromBacklog", () => {
  it("AC-31 placeFromBacklog puts the job before the chosen job, at the end when before is null or gone, and in an empty order", () => {
    const job = { id: "app-9", ticket_number: 9 };
    const before = placeFromBacklog(withPlacement(["app-1", "app-2"], "app-2"), job);
    expect(before.order).toEqual(["app-1", "app-9", "app-2"]);
    expect(before.backlog).toEqual([{ ticket: 10, before: null, by: "olivia", at }]);
    expect(placeFromBacklog(withPlacement(["app-1", "app-2"], null), job).order).toEqual(["app-1", "app-2", "app-9"]);
    expect(placeFromBacklog(withPlacement(["app-1", "app-2"], "app-7"), job).order).toEqual(["app-1", "app-2", "app-9"]);
    expect(placeFromBacklog(withPlacement([], null), job).order).toEqual(["app-9"]);
    const none = withPlacement(["app-1"], null);
    expect(placeFromBacklog(none, { id: "app-5", ticket_number: 5 })).toBe(none);
  });
});

describe("intake with a backlog placement", () => {
  async function setup() {
    const root = tempDir();
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [{ id: "app", repo: "acme/app", local_path: root, trigger_allowlist: ["alice"], approvers: ["alice"], timezone: "UTC" }],
    });
    const store = new SqliteStore(":memory:");
    const forge = new FakeForge();
    const engine = new Engine({ config, store, forge: () => forge, driver: () => new ScriptedDriver({}) });
    const project = config.projects[0]!;
    await store.createJob("app", 1, { state: "planning" });
    await store.createJob("app", 2, { state: "planning" });
    // The server added the label with its own token: the actor is the bot, not on the allowlist.
    forge.addTicket(9, "Backlog issue", "body", "codeplant-bot");
    await store.savePlan(withPlacement(["app-1", "app-2"], "app-2"));
    return { engine, store, project };
  }

  it("AC-31 with the flag on, intake of a ticket with a placement creates a job at the chosen place in the order", async () => {
    setFlag("production_plan", true);
    const { engine, store, project } = await setup();
    const job = await engine.intakeTicket(project, 9, "codeplant-bot");
    expect(job?.id).toBe("app-9");
    const plan = await store.getPlan("app");
    expect(plan.order).toEqual(["app-1", "app-9", "app-2"]);
    expect(plan.backlog?.map((p) => p.ticket)).toEqual([10]);
    const intake = (await store.listEvents("app-9")).find((e) => e.type === "intake");
    expect(intake?.data.triggeredBy).toBe("olivia");
  });

  it("AC-31 the same setup with the flag off ignores the placement, as before", async () => {
    const { engine, store, project } = await setup();
    expect(await engine.intakeTicket(project, 9, "codeplant-bot")).toBeNull();
    expect((await store.getPlan("app")).order).toEqual(["app-1", "app-2"]);
    setFlag("production_plan", true);
    expect((await engine.intakeTicket(project, 9, "codeplant-bot"))?.id).toBe("app-9");
  });
});
