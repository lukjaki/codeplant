import { beforeEach, describe, expect, it } from "vitest";
import type { CliResult } from "../desktop/src/cli.js";
import { menuState } from "../desktop/src/menu.js";
import { setFlag } from "../src/flags.js";

const FOUND: CliResult = { kind: "found", path: "/opt/homebrew/bin/codeplant", envPath: "/usr/bin" };
const NOT_FOUND: CliResult = { kind: "not-found", envPath: "/usr/bin", instructions: "Install codeplant" };

describe("desktop menu state", () => {
  beforeEach(() => setFlag("desktop_app", true));

  it("AC-3 a not-found CLI disables Start", () => {
    const menu = menuState({ cli: NOT_FOUND, supervisor: "stopped" });
    expect(menu.start).toBe(false);
    expect(menu.label).toMatch(/not found/i);
    expect(menuState({ cli: FOUND, supervisor: "stopped" }).start).toBe(true);
  });

  it("AC-16 a missing config file disables Start", () => {
    expect(menuState({ cli: FOUND, supervisor: "stopped", configExists: false }).start).toBe(false);
    expect(menuState({ cli: FOUND, supervisor: "stopped", configExists: true }).start).toBe(true);
  });

  it("AC-6 an external factory disables Start, Stop and Restart", () => {
    const menu = menuState({ cli: FOUND, supervisor: "running-external" });
    expect(menu).toMatchObject({ start: false, stop: false, restart: false, openDashboard: true, settings: true, quit: true });
    expect(menu.label).toMatch(/external/i);
  });

  it("an owned running factory enables Stop and Restart, not Start", () => {
    expect(menuState({ cli: FOUND, supervisor: "running-owned" })).toMatchObject({
      start: false,
      stop: true,
      restart: true,
      openDashboard: true,
    });
  });

  it("a stopped factory disables Stop, Restart and Open dashboard", () => {
    expect(menuState({ cli: FOUND, supervisor: "stopped" })).toMatchObject({
      start: true,
      stop: false,
      restart: false,
      openDashboard: false,
    });
  });

  it("AC-6 accepts the supervisor object as well as its state string", () => {
    const supervisor = { state: () => "running-external" as const };
    expect(menuState({ cli: FOUND, supervisor })).toEqual(menuState({ cli: FOUND, supervisor: "running-external" }));
    expect(menuState({ cli: NOT_FOUND, supervisor: { state: () => "stopped" as const } }).start).toBe(false);
  });

  it("AC-14 the label shows Restart pending", () => {
    const menu = menuState({ cli: FOUND, supervisor: "running-owned", restartAfterUpdate: true, update: "restart-pending" });
    expect(menu.label).toBe("Restart pending");
    expect(menu).toMatchObject({ stop: true, restart: false, openDashboard: true });
    expect(menuState({ cli: FOUND, supervisor: "running-owned", restartAfterUpdate: true, update: "idle" }).label).toBe("Factory running");
  });

  it("AC-15 an owned factory with auto-restart off shows the Restart item", () => {
    expect(menuState({ cli: FOUND, supervisor: "running-owned", restartAfterUpdate: false, update: "restart-available" }).restart).toBe(true);
    expect(menuState({ cli: FOUND, supervisor: "running-owned", restartAfterUpdate: false }).restart).toBe(true);
  });

  it("AC-15 an owned factory with auto-restart on hides the Restart item, and an external factory never shows it", () => {
    expect(menuState({ cli: FOUND, supervisor: "running-owned", restartAfterUpdate: true }).restart).toBe(false);
    expect(menuState({ cli: FOUND, supervisor: "running-external", restartAfterUpdate: false, update: "idle" }).restart).toBe(false);
    expect(menuState({ cli: FOUND, supervisor: "running-external", restartAfterUpdate: true }).restart).toBe(false);
  });

  it("menuState throws while desktop_app is off", () => {
    setFlag("desktop_app", false);
    expect(() => menuState({ cli: FOUND, supervisor: "stopped" })).toThrow(/desktop_app/);
  });
});
