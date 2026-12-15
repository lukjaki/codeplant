import { requireDesktopApp } from "./flag.js";
import type { Fs } from "./ports.js";

/** The app's own preferences (D6). codeplant never reads this file. */
export interface Settings {
  /** Notify when a job starts to wait. */
  notify: boolean;
  /** Play a sound with a notification. */
  sound: boolean;
  /** Remind about a job that still waits. */
  remind: boolean;
  remindEveryHours: number;
  /** Start the factory when the app opens. */
  startOnOpen: boolean;
  /** Restart the factory after a CLI update. */
  restartAfterUpdate: boolean;
  /** Path to the `codeplant` CLI; empty means auto-detect. */
  cliPath: string;
}

export const DEFAULT_SETTINGS: Readonly<Settings> = Object.freeze({
  notify: true,
  sound: true,
  remind: false,
  remindEveryHours: 4,
  startOnOpen: false,
  restartAfterUpdate: true,
  cliPath: "",
});

const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
const bool = (v: unknown, fallback: boolean) => (typeof v === "boolean" ? v : fallback);

/** Reads the settings file. A missing file, invalid JSON, a missing key or a wrong value gives the default. */
export async function loadSettings(fs: Fs, file: string): Promise<Settings> {
  requireDesktopApp();
  let raw: unknown = undefined;
  try {
    raw = JSON.parse(await fs.readText(file));
  } catch {
    // missing or unreadable file: every default
  }
  const r = isRecord(raw) ? raw : {};
  const d = DEFAULT_SETTINGS;
  const hours = r.remindEveryHours;
  return {
    notify: bool(r.notify, d.notify),
    sound: bool(r.sound, d.sound),
    remind: bool(r.remind, d.remind),
    remindEveryHours: typeof hours === "number" && Number.isFinite(hours) && hours > 0 ? hours : d.remindEveryHours,
    startOnOpen: bool(r.startOnOpen, d.startOnOpen),
    restartAfterUpdate: bool(r.restartAfterUpdate, d.restartAfterUpdate),
    cliPath: typeof r.cliPath === "string" ? r.cliPath : d.cliPath,
  };
}

/** Writes the settings file, and creates its folder first. */
export async function saveSettings(fs: Fs, file: string, settings: Settings): Promise<void> {
  requireDesktopApp();
  const slash = file.lastIndexOf("/");
  if (slash > 0) await fs.mkdir(file.slice(0, slash));
  await fs.writeText(file, `${JSON.stringify(settings, null, 2)}\n`);
}
