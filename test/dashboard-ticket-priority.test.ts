import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ticketPriorityText } from "../dashboard/src/format.ts";
import { parseConfig } from "../src/config.js";
import { Engine } from "../src/engine/engine.js";
import { setFlag } from "../src/flags.js";
import { EnvSecretProvider } from "../src/secrets.js";
import { CodeplantServer } from "../src/server/server.js";
import { SqliteStore } from "../src/store/sqlite.js";
import { FakeForge, ScriptedDriver, tempDir } from "./helpers.js";

describe("ticket priority on the dashboard", () => {
  it("AC-22 ticketPriorityText shows p1 (aged from p2) for an aged p2 job", () => {
    setFlag("ticket_priority", true);
    expect(ticketPriorityText({ priority: "p2", effective_priority: "p1" })).toBe("p1 (aged from p2)");
    expect(ticketPriorityText({ priority: "p2", effective_priority: "p2" })).toBe("p2");
    expect(ticketPriorityText({})).toBeNull();
  });

  describe("GET /api/jobs", () => {
    let server: CodeplantServer | undefined;
    afterEach(async () => {
      await server?.stop();
      server = undefined;
    });

    async function jobsFromApi(): Promise<Record<string, unknown>[]> {
      const root = tempDir();
      const config = parseConfig({
        data_dir: join(root, "data"),
        poll_interval_seconds: 3600,
        server: { admins: [] },
        projects: [
          {
            id: "app",
            repo: "acme/app",
            local_path: root,
            trigger_allowlist: ["alice"],
            approvers: ["alice"],
            limits: { priority_aging_minutes: 240 },
          },
        ],
      });
      const store = new SqliteStore(":memory:");
      const forge = new FakeForge();
      const driver = new ScriptedDriver({ grill: () => {} });
      const engine = new Engine({ config, store, forge: () => forge, driver: () => driver });
      engine.runUntilIdle = async () => 0;
      server = new CodeplantServer({ config, store, engine, secrets: new EnvSecretProvider({}), dashboardDir: join(root, "none") });
      const { port } = await server.start(0, "127.0.0.1");
      const since = new Date(Date.now() - 300 * 60_000).toISOString();
      await store.createJob("app", 7, { state: "implementing", priority: "p2", runnable_since: since });
      return (await (await fetch(`http://127.0.0.1:${port}/api/jobs`)).json()) as Record<string, unknown>[];
    }

    it("AC-22 returns priority and effective_priority for an aged job, which the dashboard formats", async () => {
      setFlag("ticket_priority", true);
      const [job] = await jobsFromApi();
      expect(job).toMatchObject({ id: "app-7", priority: "p2", effective_priority: "p1" });
      expect(ticketPriorityText(job as Parameters<typeof ticketPriorityText>[0])).toBe("p1 (aged from p2)");
    });

    it("returns no priority fields with the flag off", async () => {
      const [job] = await jobsFromApi();
      expect(job).not.toHaveProperty("priority");
      expect(job).not.toHaveProperty("effective_priority");
      expect(ticketPriorityText(job as Parameters<typeof ticketPriorityText>[0])).toBeNull();
    });
  });
});
