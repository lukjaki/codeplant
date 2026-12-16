import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { SetupOptions } from "../src/setup.js";

describe("codeplant setup CLI", () => {
  async function runCli(args: string[], exitCode: number): Promise<{ opts: SetupOptions; code: number }> {
    const argv = process.argv;
    const saved = process.exitCode;
    const runSetup = vi.fn(async (_opts: SetupOptions) => ({ exitCode, written: true }));
    try {
      process.argv = [argv[0] ?? "node", "codeplant", "-c", join("/nonexistent", "config.yml"), ...args];
      process.exitCode = undefined;
      vi.resetModules();
      vi.doMock("../src/setup.js", async (orig) => ({ ...(await orig<typeof import("../src/setup.js")>()), runSetup }));
      await import("../src/cli.js");
      await vi.waitFor(() => expect(process.exitCode).toBeDefined());
      expect(runSetup).toHaveBeenCalledTimes(1);
      return { opts: runSetup.mock.calls[0]![0], code: Number(process.exitCode) };
    } finally {
      vi.doUnmock("../src/setup.js");
      process.argv = argv;
      process.exitCode = saved;
    }
  }

  it("AC-1 codeplant setup --yes passes the config path and the options to runSetup and exits with its code", async () => {
    const { opts, code } = await runCli(
      ["setup", "--yes", "--repo", "acme/widget", "--path", "/tmp/widget", "--offline", "--trigger-allowlist", "alice", "--driver", "codex"],
      3,
    );
    expect(code).toBe(3);
    expect(opts).toMatchObject({
      configPath: join("/nonexistent", "config.yml"),
      yes: true,
      update: false,
      offline: true,
      repo: "acme/widget",
      localPath: "/tmp/widget",
      clone: false,
      tokenStdin: false,
      triggerAllowlist: "alice",
      driver: "codex",
      input: undefined,
      output: process.stdout,
    });
    expect(opts.projectId).toBeUndefined();
    expect(opts.approvers).toBeUndefined();
  });
});
