import { describe, expect, it } from "vitest";
import { resolveCli } from "../desktop/src/cli.js";
import { FakeFs, FakeShell } from "./desktop-fakes.js";

const LOGIN_PATH = "/usr/bin:/opt/homebrew/bin:/Users/me/Library/pnpm";

function loginShell(path = LOGIN_PATH) {
  return new FakeShell((command, args) =>
    command === "/bin/zsh" && args.join(" ") === "-il -c echo $PATH" ? { code: 0, stdout: `${path}\n`, stderr: "" } : undefined,
  );
}

describe("desktop CLI discovery", () => {
  it("expands the saved home-relative runner path without shell evaluation", async () => {
    const fs = new FakeFs();
    fs.executables.add("/Users/me/.codeplant/runner/dist/cli.js");
    const cli = await resolveCli({ cliPath: "~/.codeplant/runner/dist/cli.js", home: "/Users/me/", shellPath: "/bin/zsh", shell: loginShell(), fs });
    expect(cli).toMatchObject({ kind: "found", path: "/Users/me/.codeplant/runner/dist/cli.js" });
  });

  it("AC-1 finds codeplant on the login shell PATH", async () => {
    const fs = new FakeFs();
    fs.executables.add("/opt/homebrew/bin/codeplant");
    fs.executables.add("/Users/me/Library/pnpm/codeplant");
    const shell = loginShell();
    const cli = await resolveCli({ cliPath: "", shellPath: "/bin/zsh", shell, fs });
    expect(cli).toEqual({ kind: "found", path: "/opt/homebrew/bin/codeplant", envPath: LOGIN_PATH });
    expect(shell.calls).toHaveLength(1);
  });

  it("AC-1 skips a codeplant file that is not executable", async () => {
    const fs = new FakeFs();
    fs.files.set("/opt/homebrew/bin/codeplant", "not executable");
    fs.executables.add("/Users/me/Library/pnpm/codeplant");
    const cli = await resolveCli({ cliPath: "", shellPath: "/bin/zsh", shell: loginShell(), fs });
    expect(cli).toEqual({ kind: "found", path: "/Users/me/Library/pnpm/codeplant", envPath: LOGIN_PATH });
  });

  it("AC-2 the CLI path setting overrides the PATH", async () => {
    const fs = new FakeFs();
    fs.executables.add("/opt/homebrew/bin/codeplant");
    fs.executables.add("/custom/codeplant");
    const cli = await resolveCli({ cliPath: "/custom/codeplant", shellPath: "/bin/zsh", shell: loginShell(), fs });
    expect(cli).toEqual({ kind: "found", path: "/custom/codeplant", envPath: LOGIN_PATH });
  });

  it("AC-3 returns not-found with install instructions", async () => {
    const cli = await resolveCli({ cliPath: "", shellPath: "/bin/zsh", shell: loginShell(), fs: new FakeFs() });
    expect(cli.kind).toBe("not-found");
    if (cli.kind !== "not-found") throw new Error("unreachable");
    expect(cli.envPath).toBe(LOGIN_PATH);
    expect(cli.instructions).toMatch(/install/i);
    expect(cli.instructions).toMatch(/codeplant/);
  });

  it("AC-3 returns not-found when the login shell fails", async () => {
    const shell = new FakeShell(() => ({ code: 1, stdout: "", stderr: "boom" }));
    const cli = await resolveCli({ cliPath: "", shellPath: "/bin/zsh", shell, fs: new FakeFs() });
    expect(cli.kind).toBe("not-found");
  });
});
