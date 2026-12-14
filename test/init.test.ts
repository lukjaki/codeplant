import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { loadSkill } from "../src/brief.js";
import { parseConfig } from "../src/config.js";
import { runInit } from "../src/init.js";
import { FakeForge, makeRepo, RECIPE, SAMPLE_REPO, ScriptedDriver, tempDir } from "./helpers.js";

describe("codeplant init", () => {
  it("AC-5 the init brief contains the Writing style section", async () => {
    const root = tempDir();
    const { ".codeplant/recipe.yml": _recipe, ...repo } = SAMPLE_REPO;
    const { origin, local } = await makeRepo(root, repo);
    const config = parseConfig({
      data_dir: join(root, "data"),
      projects: [{ id: "app", forge: "github", repo: "acme/app", local_path: local, trigger_allowlist: ["alice"], approvers: ["alice"] }],
    });
    let brief = "";
    const driver = new ScriptedDriver({
      init: (ctx) => {
        brief = ctx.brief;
        ctx.write(".codeplant/recipe.yml", RECIPE);
        ctx.write(".codeplant/out/init.json", JSON.stringify({ contract: "codeplant/0.1", summary: "Drafted the recipe.", imported: [] }));
      },
    });

    const result = await runInit({ project: config.projects[0]!, forge: new FakeForge("acme/app", origin), driver, dataDir: config.data_dir });

    expect(result).toHaveProperty("url");
    expect(brief).toContain(`## Writing style\n\n${loadSkill("plain-english")}\n`);
  });
});
