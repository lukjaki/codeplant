import { appDataDir, homeDir, join } from "@tauri-apps/api/path";

export async function appPaths(): Promise<{ configFile: string; settingsFile: string }> {
  return {
    configFile: await join(await homeDir(), ".codeplant", "config.yml"),
    settingsFile: await join(await appDataDir(), "settings.json"),
  };
}
