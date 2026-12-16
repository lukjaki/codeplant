import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const DESKTOP = join(import.meta.dirname, "..", "desktop");

/**
 * Tauri API calls that the `core:*:default` permission sets do not cover. A call without its
 * permission is refused at run time, and in the hidden main page that stops the app before the
 * menu-bar icon exists.
 */
const NOT_IN_DEFAULTS: Record<string, string> = {
  defaultWindowIcon: "core:app:allow-default-window-icon",
};

async function uiSources(): Promise<string> {
  const dir = join(DESKTOP, "ui");
  const files = (await readdir(dir)).filter((f) => f.endsWith(".ts"));
  return (await Promise.all(files.map((f) => readFile(join(dir, f), "utf8")))).join("\n");
}

describe("desktop capabilities", () => {
  it("grants every Tauri API call in desktop/ui that the default permission sets leave out", async () => {
    const capability = JSON.parse(await readFile(join(DESKTOP, "src-tauri", "capabilities", "default.json"), "utf8")) as {
      permissions: (string | { identifier: string })[];
    };
    const granted = capability.permissions.map((p) => (typeof p === "string" ? p : p.identifier));
    const ui = await uiSources();
    const used = Object.keys(NOT_IN_DEFAULTS).filter((call) => new RegExp(`\\b${call}\\(`).test(ui));
    expect(used).toContain("defaultWindowIcon");
    for (const call of used) expect(granted, call).toContain(NOT_IN_DEFAULTS[call]);
  });
});
