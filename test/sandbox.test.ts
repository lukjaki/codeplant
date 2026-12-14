import { existsSync, readFileSync, realpathSync, rmSync } from "node:fs";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { DockerSandbox, containerName, isDockerAvailable, type ExecFn } from "../src/sandbox/docker.js";
import { exec, type ExecResult } from "../src/util/exec.js";
import { tempDir } from "./helpers.js";

const ok = (stdout = ""): ExecResult => ({ code: 0, stdout, stderr: "", timedOut: false, durationMs: 1 });
const fail = (stderr = "error"): ExecResult => ({ code: 1, stdout: "", stderr, timedOut: false, durationMs: 1 });

/** Fake docker CLI: records every call; `respond` decides the result (default: success). */
function fakeDocker(respond: (args: string[]) => ExecResult | Promise<ExecResult> = () => ok()) {
  const calls: { args: string[]; timeoutMs?: number }[] = [];
  const exec: ExecFn = async (cmd, args, opts) => {
    expect(cmd).toBe("docker");
    calls.push({ args, timeoutMs: opts.timeoutMs });
    return respond(args);
  };
  return { exec, calls, argv: () => calls.map((c) => c.args.join(" ")) };
}

const WS = "/work/jobs/p-1";

describe("DockerSandbox (fake docker)", () => {
  it("sanitises container names", () => {
    expect(containerName("acme/web-12")).toBe("codeplant-acme_web-12");
    expect(containerName("p-1.a_b")).toBe("codeplant-p-1.a_b");
  });

  it("creates an isolated, labelled container when none exists", async () => {
    const fake = fakeDocker((args) => (args[0] === "inspect" ? fail("No such object") : ok()));
    const sb = new DockerSandbox({ exec: fake.exec });
    const runner = await sb.runnerFor({ id: "p-1", workspace: WS, image: "alpine:3.20" });
    expect(runner.kind).toBe("docker");
    expect(fake.argv()).toEqual([
      "inspect --format {{.State.Running}} codeplant-p-1",
      `create --init --name codeplant-p-1 --label codeplant=1 --label codeplant.job=p-1 -v ${WS}:${WS} -w ${WS} alpine:3.20 sleep infinity`,
      "network disconnect bridge codeplant-p-1",
      "start codeplant-p-1",
    ]);
  });

  it("uses the default image and removes the container if isolating it fails", async () => {
    const fake = fakeDocker((args) => {
      if (args[0] === "inspect") return fail();
      if (args[0] === "network") return fail("boom");
      return ok();
    });
    const sb = new DockerSandbox({ exec: fake.exec, defaultImage: "node:22-bookworm" });
    await expect(sb.runnerFor({ id: "p-1", workspace: WS })).rejects.toThrow(/boom/);
    expect(fake.argv()[1]).toContain(" node:22-bookworm sleep infinity");
    expect(fake.argv().at(-1)).toBe("rm -f codeplant-p-1");
  });

  it("reuses a running container and starts a stopped one (detaching stale networks first)", async () => {
    const running = fakeDocker((args) => (args[0] === "inspect" ? ok("true\n") : ok()));
    await new DockerSandbox({ exec: running.exec }).runnerFor({ id: "p-1", workspace: WS });
    expect(running.argv()).toEqual([
      "inspect --format {{.State.Running}} codeplant-p-1",
      "network disconnect -f bridge codeplant-p-1",
    ]);

    const stopped = fakeDocker((args) => (args[0] === "inspect" ? ok("false\n") : args[0] === "network" ? fail("not connected") : ok()));
    await new DockerSandbox({ exec: stopped.exec, egressNetwork: "cp-egress" }).runnerFor({ id: "p-1", workspace: WS });
    expect(stopped.argv()).toEqual([
      "inspect --format {{.State.Running}} codeplant-p-1",
      "network disconnect -f bridge codeplant-p-1",
      "network disconnect -f cp-egress codeplant-p-1",
      "start codeplant-p-1",
    ]);
  });

  async function runnerWith(fake: ReturnType<typeof fakeDocker>, opts: ConstructorParameters<typeof DockerSandbox>[0] = {}) {
    const sb = new DockerSandbox({ exec: fake.exec, ...opts });
    const runner = await sb.runnerFor({ id: "p-1", workspace: WS, egressAllowlist: ["registry.npmjs.org"] });
    fake.calls.length = 0;
    return runner;
  }

  it("builds docker exec for plain and shell commands", async () => {
    const fake = fakeDocker((args) => (args[0] === "inspect" ? ok("true") : ok("out")));
    const runner = await runnerWith(fake);
    const r = await runner.run("git", ["status", "--short"], { cwd: `${WS}/sub`, env: { A: "1", B: "x y" } });
    expect(r.stdout).toBe("out");
    await runner.run("npm test && echo done", [], { cwd: WS, shell: true });
    expect(fake.calls.map((c) => c.args)).toEqual([
      ["exec", "-w", `${WS}/sub`, "-e", "A=1", "-e", "B=x y", "codeplant-p-1", "git", "status", "--short"],
      ["exec", "-w", WS, "codeplant-p-1", "sh", "-c", "npm test && echo done"],
    ]);
  });

  it("applies timeouts both inside the container and on the docker client", async () => {
    const fake = fakeDocker((args) => (args[0] === "inspect" ? ok("true") : ok()));
    const runner = await runnerWith(fake);
    await runner.run("sleep", ["100"], { cwd: WS, timeoutMs: 1500 });
    expect(fake.calls[0]!.args).toEqual(["exec", "-w", WS, "codeplant-p-1", "timeout", "-s", "KILL", "2", "sleep", "100"]);
    expect(fake.calls[0]!.timeoutMs).toBe(6500);
  });

  it("rejects a cwd outside the workspace", async () => {
    const fake = fakeDocker((args) => (args[0] === "inspect" ? ok("true") : ok()));
    const runner = await runnerWith(fake);
    await expect(runner.run("ls", [], { cwd: "/work/jobs" })).rejects.toThrow(/outside the job workspace/);
    await expect(runner.run("ls", [], { cwd: `${WS}/../p-2` })).rejects.toThrow(/outside/);
    await expect(runner.run("ls", [], { cwd: "/etc" })).rejects.toThrow(/outside/);
    await expect(runner.run("ls", [], { cwd: `${WS}-evil` })).rejects.toThrow(/outside/);
    expect(fake.calls).toEqual([]);
    // Relative paths resolve against the workspace; names starting with ".." are fine.
    await runner.run("ls", [], { cwd: "..cache" });
    expect(fake.calls[0]!.args.slice(0, 3)).toEqual(["exec", "-w", `${WS}/..cache`]);
  });

  it("network none runs with no attach; full attaches bridge around the command", async () => {
    const fake = fakeDocker((args) => (args[0] === "inspect" ? ok("true") : ok()));
    const runner = await runnerWith(fake);
    await runner.run("true", [], { cwd: WS });
    await runner.run("npm", ["ci"], { cwd: WS, network: "full" });
    expect(fake.argv()).toEqual([
      `exec -w ${WS} codeplant-p-1 true`,
      "network connect bridge codeplant-p-1",
      `exec -w ${WS} codeplant-p-1 npm ci`,
      "network disconnect -f bridge codeplant-p-1",
    ]);
  });

  it("disconnects even when the command throws", async () => {
    const fake = fakeDocker((args) => {
      if (args[0] === "inspect") return ok("true");
      if (args[0] === "exec") throw new Error("spawn failed");
      return ok();
    });
    const runner = await runnerWith(fake);
    await expect(runner.run("npm", ["ci"], { cwd: WS, network: "full" })).rejects.toThrow(/spawn failed/);
    expect(fake.argv().at(-1)).toBe("network disconnect -f bridge codeplant-p-1");
  });

  it("serialises commands per container so none never overlaps an attached network", async () => {
    const order: string[] = [];
    let release!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const fake = fakeDocker(async (args) => {
      if (args[0] === "inspect") return ok("true");
      order.push(args[0] === "exec" ? `exec ${args.at(-1)}` : `${args[1]}`);
      if (args.at(-1) === "slow") await gate;
      return ok();
    });
    const runner = await runnerWith(fake);
    order.length = 0;
    const a = runner.run("slow", [], { cwd: WS, network: "full" });
    const b = runner.run("fast", [], { cwd: WS, network: "none" });
    await new Promise((r) => setTimeout(r, 20));
    expect(order).toEqual(["connect", "exec slow"]);
    release();
    await Promise.all([a, b]);
    expect(order).toEqual(["connect", "exec slow", "disconnect", "exec fast"]);
  });

  it("egress with a proxy attaches the egress network and injects proxy env", async () => {
    const fake = fakeDocker((args) => (args[0] === "inspect" ? ok("true") : ok()));
    const runner = await runnerWith(fake, { egressProxy: "http://proxy:3128", egressNetwork: "cp-egress" });
    await runner.run("npm", ["ci"], { cwd: WS, network: "egress", env: { NO_PROXY: "internal" } });
    const [connect, execCall, disconnect] = fake.calls.map((c) => c.args);
    expect(connect).toEqual(["network", "connect", "cp-egress", "codeplant-p-1"]);
    expect(disconnect).toEqual(["network", "disconnect", "-f", "cp-egress", "codeplant-p-1"]);
    const env = execCall!.filter((_, i) => execCall![i - 1] === "-e");
    expect(env).toEqual(
      expect.arrayContaining([
        "HTTP_PROXY=http://proxy:3128",
        "HTTPS_PROXY=http://proxy:3128",
        "https_proxy=http://proxy:3128",
        "NO_PROXY=internal",
        "no_proxy=localhost,127.0.0.1,::1",
        "CODEPLANT_EGRESS_ALLOWLIST=registry.npmjs.org",
      ]),
    );
  });

  it("egress without a proxy behaves like full and warns once", async () => {
    const fake = fakeDocker((args) => (args[0] === "inspect" ? ok("true") : ok()));
    const warnings: string[] = [];
    const runner = await runnerWith(fake, { warn: (m) => warnings.push(m) });
    await runner.run("a", [], { cwd: WS, network: "egress" });
    await runner.run("b", [], { cwd: WS, network: "egress" });
    expect(warnings).toHaveLength(1);
    expect(fake.argv()).toEqual([
      "network connect bridge codeplant-p-1",
      `exec -w ${WS} codeplant-p-1 a`,
      "network disconnect -f bridge codeplant-p-1",
      "network connect bridge codeplant-p-1",
      `exec -w ${WS} codeplant-p-1 b`,
      "network disconnect -f bridge codeplant-p-1",
    ]);
  });

  it("release removes the container and tolerates a missing one", async () => {
    const fake = fakeDocker((args) => (args.includes("gone") || args.includes("codeplant-gone") ? fail("Error: No such container: codeplant-gone") : ok()));
    const sb = new DockerSandbox({ exec: fake.exec });
    await sb.release("p-1");
    await sb.release("gone");
    expect(fake.argv()).toEqual(["rm -f codeplant-p-1", "rm -f codeplant-gone"]);
    const broken = new DockerSandbox({ exec: async () => fail("daemon down") });
    await expect(broken.release("p-1")).rejects.toThrow(/daemon down/);
  });

  it("orphans lists labelled containers whose job is not active", async () => {
    const fake = fakeDocker(() => ok("p-1\np-2\n\np-3\np-2\n"));
    const sb = new DockerSandbox({ exec: fake.exec });
    expect(await sb.orphans(["p-2"])).toEqual(["p-1", "p-3"]);
    expect(fake.calls[0]!.args).toEqual(["ps", "-a", "--filter", "label=codeplant=1", "--format", '{{.Label "codeplant.job"}}']);
  });

  it("isDockerAvailable reflects the CLI result", async () => {
    expect(await isDockerAvailable("docker", async () => ok("29.0.0\n"))).toBe(true);
    expect(await isDockerAvailable("docker", async () => fail())).toBe(false);
    expect(
      await isDockerAvailable("docker", async () => {
        throw new Error("ENOENT");
      }),
    ).toBe(false);
  });
});

const IMAGE = process.env.CODEPLANT_TEST_DOCKER_IMAGE ?? "alpine:3.20";

/** Docker is up and the test image is present (pulled here if needed, with a time limit). */
async function dockerReady(): Promise<boolean> {
  if (!(await isDockerAvailable())) return false;
  const cwd = process.cwd();
  if ((await exec("docker", ["image", "inspect", IMAGE], { cwd })).code === 0) return true;
  const pull = await exec("docker", ["pull", "-q", IMAGE], { cwd, timeoutMs: 120_000 });
  if (pull.code !== 0) console.warn(`skipping docker integration test: cannot pull ${IMAGE}: ${pull.stderr.trim() || "timed out"}`);
  return pull.code === 0;
}
const dockerAvailable = await dockerReady();

describe("DockerSandbox (real docker)", () => {
  const jobId = `sandbox-test-${process.pid}-${Date.now()}`;
  const sb = new DockerSandbox({ defaultImage: IMAGE });
  let ws: string | undefined;

  afterAll(async () => {
    if (!dockerAvailable) return;
    await sb.release(jobId).catch(() => {});
    if (ws) rmSync(ws, { recursive: true, force: true });
  });

  it.skipIf(!dockerAvailable)(
    "runs commands in a per-job container with the workspace mounted and network isolated",
    async () => {
      ws = realpathSync(tempDir("codeplant-sandbox-"));
      const runner = await sb.runnerFor({ id: jobId, workspace: ws });

      const write = await runner.run('echo hi > f.txt && echo "$GREETING"', [], { cwd: ws, shell: true, env: { GREETING: "hello" } });
      expect(write.code).toBe(0);
      expect(write.stdout.trim()).toBe("hello");
      expect(existsSync(join(ws, "f.txt"))).toBe(true);
      expect(readFileSync(join(ws, "f.txt"), "utf8")).toBe("hi\n");

      // Reuse: a second runnerFor returns the same container.
      const again = await sb.runnerFor({ id: jobId, workspace: ws });
      expect((await again.run("cat", ["f.txt"], { cwd: ws })).stdout).toBe("hi\n");

      const offline = await runner.run("wget", ["-T", "3", "-q", "-O-", "http://example.com"], { cwd: ws, network: "none" });
      expect(offline.code).not.toBe(0);
      const ifaces = await runner.run("cat", ["/proc/net/dev"], { cwd: ws });
      expect(ifaces.stdout).not.toMatch(/eth0/);
      // "full" attaches a network interface only for the duration of the command.
      const online = await runner.run("cat", ["/proc/net/dev"], { cwd: ws, network: "full" });
      expect(online.stdout).toMatch(/eth0/);
      expect((await runner.run("cat", ["/proc/net/dev"], { cwd: ws })).stdout).not.toMatch(/eth0/);

      const timed = await runner.run("sleep", ["30"], { cwd: ws, timeoutMs: 1000 });
      expect(timed.code).not.toBe(0);
      expect(timed.durationMs).toBeLessThan(15_000);

      expect(await sb.orphans([])).toContain(jobId);
      expect(await sb.orphans([jobId])).not.toContain(jobId);
      await sb.release(jobId);
      expect(await sb.orphans([])).not.toContain(jobId);
    },
    300_000,
  );
});
