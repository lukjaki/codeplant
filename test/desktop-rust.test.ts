import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { describe, expect, it } from "vitest";

const SRC = join(import.meta.dirname, "..", "desktop", "src-tauri", "src");

describe("desktop Rust sources", () => {
  it("AC-21 src-tauri/src has only main.rs, it has no #[tauri::command], and it only builds the app and registers plugins", async () => {
    expect(await readdir(SRC)).toEqual(["main.rs"]);
    const source = await readFile(join(SRC, "main.rs"), "utf8");
    expect(source).not.toMatch(/tauri::command|invoke_handler|\.setup\(|\.on_\w+\(/);
    const code = source
      .split("\n")
      .map((l) => l.replace(/\/\/.*$/, "").trim())
      .filter((l) => l !== "");
    // Only one function: main.
    expect(code.filter((l) => /\bfn\s/.test(l))).toEqual(["fn main() {"]);
    const allowed = [
      /^#!\[cfg_attr\(not\(debug_assertions\), windows_subsystem = "windows"\)\]$/,
      /^fn main\(\) \{$/,
      /^tauri::Builder::default\(\)$/,
      /^\.plugin\(tauri_plugin_\w+::init\(\)\)$/,
      /^\.run\(tauri::generate_context!\(\)\)$/,
      /^\.expect\("[^"]*"\);$/,
      /^\}$/,
    ];
    for (const line of code) expect(allowed.some((re) => re.test(line)), line).toBe(true);
  });
});
