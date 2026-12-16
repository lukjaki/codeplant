import { describe, expect, it } from "vitest";
import { loadConfigFlags } from "../desktop/src/flag.js";
import { isOn } from "../src/flags.js";
import { FakeFs } from "./desktop-fakes.js";

const CONFIG = "/Users/me/.codeplant/config.yml";

describe("desktop config flags", () => {
  it("the app turns desktop_app on only when config.yml lists it, and a missing or invalid file leaves it off", async () => {
    const fs = new FakeFs();
    expect(await loadConfigFlags(fs, CONFIG)).toBe(false);

    fs.files.set(CONFIG, "flags: [factory_activity]\n");
    expect(await loadConfigFlags(fs, CONFIG)).toBe(false);
    expect(isOn("factory_activity")).toBe(true);

    fs.files.set(CONFIG, "flags:\n  - desktop_app\n  - no_such_flag\n");
    expect(await loadConfigFlags(fs, CONFIG)).toBe(true);
    expect(isOn("desktop_app")).toBe(true);

    fs.files.set(CONFIG, "flags: [desktop_app\n  : : bad");
    expect(await loadConfigFlags(fs, CONFIG)).toBe(false);
    expect(isOn("desktop_app")).toBe(false);
  });
});
