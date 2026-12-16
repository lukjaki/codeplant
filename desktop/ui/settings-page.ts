/** The Settings window: a form over the app settings file. */
import { emit } from "@tauri-apps/api/event";
import { loadConfigFlags } from "../src/flag.js";
import { loadSettings, saveSettings, type Settings } from "../src/settings.js";
import { tauriFs, tauriShell } from "./adapters.js";
import { appPaths } from "./paths.js";

const BOOLS = ["notify", "sound", "remind", "startOnOpen", "restartAfterUpdate"] as const;

function input(id: string): HTMLInputElement {
  const el = document.getElementById(id);
  if (!(el instanceof HTMLInputElement)) throw new Error(`missing input #${id}`);
  return el;
}

async function main(): Promise<void> {
  const fs = tauriFs(tauriShell());
  const { configFile, settingsFile } = await appPaths();
  if (!(await loadConfigFlags(fs, configFile))) return;
  const settings = await loadSettings(fs, settingsFile);
  for (const key of BOOLS) input(key).checked = settings[key];
  input("remindEveryHours").value = String(settings.remindEveryHours);
  input("cliPath").value = settings.cliPath;

  document.getElementById("settings")?.addEventListener("submit", (event) => {
    event.preventDefault();
    const next: Settings = { ...settings };
    for (const key of BOOLS) next[key] = input(key).checked;
    next.remindEveryHours = Number(input("remindEveryHours").value);
    next.cliPath = input("cliPath").value.trim();
    void saveSettings(fs, settingsFile, next).then(async () => {
      await emit("settings-saved");
      const status = document.getElementById("status");
      if (status) status.textContent = "Saved.";
    });
  });
}

void main();
