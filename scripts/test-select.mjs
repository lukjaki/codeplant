// Runs only the tests whose name contains a tag (e.g. "AC-3") and fails when none of
// them ran: `vitest -t` exits 0 when nothing matches, which would let Verify's
// traceability check pass with no test behind the criterion.
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const tag = process.argv[2];
if (!tag) {
  console.error("usage: node scripts/test-select.mjs <tag>");
  process.exit(2);
}
const out = join(mkdtempSync(join(tmpdir(), "test-select-")), "result.json");
const r = spawnSync(
  "pnpm",
  ["exec", "vitest", "run", "-t", tag, "--exclude", "test/sandbox.test.ts", "--exclude", "test/store-postgres.test.ts", "--reporter=default", "--reporter=json", `--outputFile=${out}`],
  { stdio: "inherit" },
);
let result;
try {
  result = JSON.parse(readFileSync(out, "utf8"));
} catch {
  process.exit(r.status || 1);
}
if (result.numPassedTests + result.numFailedTests === 0) {
  console.error(`no test name contains "${tag}"`);
  process.exit(1);
}
process.exit(r.status ?? 1);
