import type { Fs, Shell } from "./ports.js";

export interface FoundCli {
  kind: "found";
  /** Full path to the `codeplant` executable. */
  path: string;
  /** The login shell PATH, for the child process environment. */
  envPath: string;
}

export interface MissingCli {
  kind: "not-found";
  envPath: string;
  instructions: string;
}

export type CliResult = FoundCli | MissingCli;

export const INSTALL_INSTRUCTIONS =
  "codeplant is not installed. Install it with `npm install -g codeplant` (or pnpm), " +
  "or set the CLI path in Settings. Then open the app again.";

export interface ResolveCliOptions {
  /** The CLI path setting; empty means search the login shell PATH. */
  cliPath: string;
  home?: string;
  /** The user's login shell, usually $SHELL. */
  shellPath: string;
  shell: Shell;
  fs: Fs;
}

/**
 * Finds `codeplant` (D7). Apps opened from Finder get a minimal PATH, so this asks the login
 * shell for the user's PATH once, and uses it both to search and to run the factory.
 */
export async function resolveCli(opts: ResolveCliOptions): Promise<CliResult> {
  const envPath = await loginShellPath(opts.shell, opts.shellPath);
  const path = opts.home && opts.cliPath.startsWith("~/") ? opts.home.replace(/\/+$/, "") + opts.cliPath.slice(1) : opts.cliPath;
  if (path && (await opts.fs.isExecutable(path))) return { kind: "found", path, envPath };
  for (const dir of envPath.split(":")) {
    if (!dir) continue;
    const candidate = `${dir.replace(/\/+$/, "")}/codeplant`;
    if (await opts.fs.isExecutable(candidate)) return { kind: "found", path: candidate, envPath };
  }
  return { kind: "not-found", envPath, instructions: INSTALL_INSTRUCTIONS };
}

async function loginShellPath(shell: Shell, shellPath: string): Promise<string> {
  try {
    // macOS users often initialize nvm and their coding agents in .zshrc.
    const r = await shell.run(shellPath, [shellPath.endsWith("/zsh") ? "-il" : "-l", "-c", "echo $PATH"]);
    if (r.code !== 0) return "";
    const lines = r.stdout.trim().split("\n");
    // Login scripts may print banners; PATH is the last line.
    return lines[lines.length - 1]?.trim() ?? "";
  } catch {
    return "";
  }
}
