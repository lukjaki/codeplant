import type { FoundCli } from "./cli.js";
import { requireDesktopApp } from "./flag.js";
import type { Fs, Shell } from "./ports.js";

export interface FirstRunOptions {
  fs: Fs;
  shell: Shell;
  /** ~/.codeplant/config.yml */
  configFile: string;
  /** The CLI that discovery found. accept() uses it when it gets no found CLI itself. */
  cli?: FoundCli;
}

export interface FirstRunResult {
  /** False when the config file existed already; then nothing was written. */
  written: boolean;
  /** The output of `codeplant doctor --offline`. */
  doctor: string;
}

export interface FirstRun {
  /** True when the config file does not exist (AC-16, AC-17). */
  isFirstRun(): Promise<boolean>;
  /**
   * The user accepts the offer: writes `codeplant config example` to the config file with an
   * exclusive create, opens it in the default editor, and runs `codeplant doctor --offline`.
   * It never overwrites an existing config file.
   * It runs `cli` when that is a found CLI, and otherwise the CLI given to createFirstRun.
   */
  accept(cli?: FoundCli): Promise<FirstRunResult>;
}

export function createFirstRun(opts: FirstRunOptions): FirstRun {
  requireDesktopApp();
  const { fs, shell, configFile } = opts;
  return {
    async isFirstRun() {
      requireDesktopApp();
      return !(await fs.exists(configFile));
    },

    async accept(given) {
      requireDesktopApp();
      const cli = given?.kind === "found" ? given : opts.cli ?? given;
      if (await fs.exists(configFile)) return { written: false, doctor: "" };
      if (!cli?.path) throw new Error("codeplant config example failed: the codeplant CLI was not found");
      const example = await shell.run(cli.path, ["config", "example"]);
      if (example.code !== 0) throw new Error(`codeplant config example failed: ${example.stderr.trim() || example.code}`);
      const slash = configFile.lastIndexOf("/");
      if (slash > 0) await fs.mkdir(configFile.slice(0, slash));
      try {
        await fs.createText(configFile, example.stdout);
      } catch {
        // The file appeared after the check: keep it as it is.
        return { written: false, doctor: "" };
      }
      await shell.run("open", ["-t", configFile]);
      const doctor = await shell.run(cli.path, ["doctor", "--offline"]);
      return { written: true, doctor: `${doctor.stdout}${doctor.stderr}`.trim() };
    },
  };
}
