import { isOn } from "../../src/flags.js";

/** Every public entry point of the desktop app calls this first: the app ships behind `desktop_app` (ADR-0021). */
export function requireDesktopApp(): void {
  if (!isOn("desktop_app")) throw new Error('the desktop app is behind the "desktop_app" feature flag, which is off');
}
