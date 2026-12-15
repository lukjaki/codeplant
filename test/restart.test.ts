import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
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
});
