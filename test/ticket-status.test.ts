import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { SqliteStore } from "../src/store/sqlite.js";
import type { JobStore } from "../src/store/types.js";
import { FakeForge, makeRepo, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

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

  function engine(driver: ScriptedDriver) {
    const config = parseConfig({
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
    return new Engine({ config, store, forge: () => forge, driver: () => driver });
  }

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
});
