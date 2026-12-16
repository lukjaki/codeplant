import { writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { HostRunner } from "../src/sandbox/host.js";
import { exec } from "../src/util/exec.js";
import { tempDir } from "./helpers.js";

describe("per-line output callback", () => {
  it("AC-6 HostRunner calls onLine for each line before the command ends", async () => {
    const cwd = tempDir();
    const seen: string[] = [];
    // After each line the command waits until the callback has written an ack file for it.
    // So the command can only end if every callback ran while the command still ran.
    // No wall-clock timing: the test stays stable on a loaded machine.
    const wait = (name: string) => `n=0; while [ ! -f ack-${name} ] && [ $n -lt 200 ]; do sleep 0.05; n=$((n+1)); done; [ -f ack-${name} ] || exit 7`;
    const script = ["one", "two", "three"].map((l) => `echo ${l}; ${wait(l)}`).join("; ");
    const r = await new HostRunner().run(script, [], {
      cwd,
      shell: true,
      onLine: (line) => {
        seen.push(line);
        writeFileSync(join(cwd, `ack-${line}`), "");
      },
    });
    expect(r.code).toBe(0);
    expect(seen).toEqual(["one", "two", "three"]);
  });

  it("AC-6 HostRunner calls onLine for each of three lines with pauses, each at a time before the run resolves", async () => {
    const cwd = tempDir();
    for (let i = 0; i < 5; i++) {
      const seen: { line: string; at: number }[] = [];
      const r = await new HostRunner().run("echo one; sleep 0.3; echo two; sleep 0.3; echo three", [], {
        cwd,
        shell: true,
        onLine: (line) => seen.push({ line, at: Date.now() }),
      });
      const endedAt = Date.now();
      expect(r.code).toBe(0);
      expect(seen.map((s) => s.line)).toEqual(["one", "two", "three"]);
      for (const s of seen) expect(s.at).toBeLessThan(endedAt);
      expect(seen[0]!.at).toBeLessThan(seen[2]!.at - 300);
    }
  });

  it("AC-6 HostRunner with onLine also reports the exit status as exitCode", async () => {
    const cwd = tempDir();
    const ok = await new HostRunner().run("echo one", [], { cwd, shell: true, onLine: () => {} });
    expect(ok.exitCode).toBe(0);
    expect(ok.code).toBe(0);
    const bad = await new HostRunner().run("echo one; exit 3", [], { cwd, shell: true, onLine: () => {} });
    expect(bad.exitCode).toBe(3);
  });

  it("exec without onLine returns no exitCode key, as before", async () => {
    const cwd = tempDir();
    const r = await exec("sh", ["-c", "true"], { cwd });
    expect("exitCode" in r).toBe(false);
  });

  it("onLine receives stderr lines and a trailing partial line", async () => {
    const cwd = tempDir();
    const lines: string[] = [];
    const r = await exec("sh", ["-c", "echo out1; echo err1 >&2; printf partial"], { cwd, onLine: (l) => lines.push(l) });
    expect(r.stdout).toBe("out1\npartial");
    expect(r.stderr).toBe("err1\n");
    expect([...lines].sort()).toEqual(["err1", "out1", "partial"]);
  });

  it("a throwing onLine does not change the result", async () => {
    const cwd = tempDir();
    const r = await exec("sh", ["-c", "echo a; echo b"], {
      cwd,
      onLine: () => {
        throw new Error("boom");
      },
    });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("a\nb\n");
  });

  it("exec without onLine returns the same stdout and stderr as before", async () => {
    const cwd = tempDir();
    const r = await exec("sh", ["-c", "echo out; echo err >&2; printf tail"], { cwd });
    expect(r.code).toBe(0);
    expect(r.stdout).toBe("out\ntail");
    expect(r.stderr).toBe("err\n");
  });
});
