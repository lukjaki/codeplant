import type { ChildProcess } from "node:child_process";
import { EventEmitter } from "node:events";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { RESTART_EXIT_CODE, supervise } from "../src/supervise.js";
import { tempDir, writeFiles } from "./helpers.js";

/** A child script: it appends its arguments to runs.log, then exits with the code in exits.json for that run. */
function childScript(exits: number[]) {
  const dir = tempDir();
  writeFiles(dir, {
    "exits.json": JSON.stringify(exits),
    "child.mjs": `import { appendFileSync, readFileSync } from "node:fs";
const dir = ${JSON.stringify(dir)};
appendFileSync(dir + "/runs.log", JSON.stringify(process.argv.slice(2)) + "\\n");
const n = readFileSync(dir + "/runs.log", "utf8").trim().split("\\n").length;
const exits = JSON.parse(readFileSync(dir + "/exits.json", "utf8"));
process.exit(exits[n - 1] ?? 0);
`,
  });
  const runs = () => readFileSync(join(dir, "runs.log"), "utf8").trim().split("\n").map((l) => JSON.parse(l) as string[]);
  return { dir, script: join(dir, "child.mjs"), runs };
}

describe("supervise", () => {
  it("AC-10 starts a new child with the same arguments when the child exits with the restart code", async () => {
    const { script, runs } = childScript([RESTART_EXIT_CODE, 0]);
    const code = await supervise({ command: process.execPath, args: [script, "run", "--restart-on-update"], signals: new EventEmitter() });
    expect(code).toBe(0);
    expect(runs()).toEqual([
      ["run", "--restart-on-update"],
      ["run", "--restart-on-update"],
    ]);
  });

  it("AC-11 exits with the child's exit code and starts no new child for any other code", async () => {
    const { script, runs } = childScript([3, 0]);
    const code = await supervise({ command: process.execPath, args: [script, "serve"], signals: new EventEmitter() });
    expect(code).toBe(3);
    expect(runs()).toHaveLength(1);
  });

  it("AC-12 passes SIGINT and SIGTERM to the running child", async () => {
    for (const sig of ["SIGINT", "SIGTERM"] as const) {
      const dir = tempDir();
      writeFiles(dir, {
        "child.mjs": `import { writeFileSync } from "node:fs";
process.on(${JSON.stringify(sig)}, () => { writeFileSync(${JSON.stringify(join(dir, "got"))}, ${JSON.stringify(sig)}); process.exit(0); });
writeFileSync(${JSON.stringify(join(dir, "ready"))}, "1");
setInterval(() => {}, 1000);
`,
      });
      const signals = new EventEmitter();
      let child: ChildProcess | null = null;
      const done = supervise({ command: process.execPath, args: [join(dir, "child.mjs")], signals, onChild: (c) => (child = c) });
      while (!existsSync(join(dir, "ready"))) await new Promise((r) => setTimeout(r, 20));
      expect(child).not.toBeNull();
      signals.emit(sig);
      expect(await done).toBe(0);
      expect(readFileSync(join(dir, "got"), "utf8")).toBe(sig);
      expect(signals.listenerCount(sig)).toBe(0);
    }
  });
});
