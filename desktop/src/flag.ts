import { parse } from "yaml";
import { applyFlags, isOn } from "../../src/flags.js";
import type { Fs } from "./ports.js";

/** Every public entry point of the desktop app calls this first: the app ships behind `desktop_app` (ADR-0021). */
export function requireDesktopApp(): void {
  if (!isOn("desktop_app")) throw new Error('the desktop app is behind the "desktop_app" feature flag, which is off');
}

/**
 * Reads the `flags:` list from ~/.codeplant/config.yml and applies it, as the CLI does at startup.
 * A missing or invalid file turns every flag off. Returns whether `desktop_app` is on.
 */
export async function loadConfigFlags(fs: Fs, configFile: string): Promise<boolean> {
  let names: string[] = [];
  try {
    const doc: unknown = parse(await fs.readText(configFile));
    if (typeof doc === "object" && doc !== null && "flags" in doc && Array.isArray(doc.flags)) {
      names = doc.flags.filter((f: unknown): f is string => typeof f === "string");
    }
  } catch {
    // missing or invalid file: every flag stays off
  }
  applyFlags(names);
  return isOn("desktop_app");
}
