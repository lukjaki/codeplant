import { isAbsolute, relative, resolve, sep } from "node:path";
import { exec as realExec, type ExecOptions, type ExecResult } from "../util/exec.js";
import type { CommandRunner, RunOptions, Sandbox, SandboxJob } from "./types.js";

export type ExecFn = (cmd: string, args: string[], opts: ExecOptions) => Promise<ExecResult>;

export interface DockerSandboxOptions {
  /** Image used when the job (recipe) names none. */
  defaultImage?: string;
  /** Docker CLI binary. */
  docker?: string;
  /**
   * Filtering HTTP(S) proxy URL for the "egress" policy (e.g. http://codeplant-egress:3128).
   * The proxy enforces the job's allowlist; commands get HTTP_PROXY/HTTPS_PROXY/NO_PROXY.
   */
  egressProxy?: string;
  /**
   * Docker network attached for "egress" commands. For real enforcement, make it an
   * `--internal` network whose only way out is the proxy. Defaults to "bridge" (advisory only).
   */
  egressNetwork?: string;
  /** Injectable for tests. */
  exec?: ExecFn;
  /** Warnings sink (defaults to console.warn). */
  warn?: (msg: string) => void;
}

const LABEL = "codeplant";
const JOB_LABEL = "codeplant.job";
const FULL_NETWORK = "bridge";

/** Container name for a job: docker allows [a-zA-Z0-9][a-zA-Z0-9_.-]. */
export function containerName(jobId: string): string {
  return `codeplant-${jobId.replace(/[^a-zA-Z0-9_.-]/g, "_")}`;
}

export async function isDockerAvailable(docker = "docker", exec: ExecFn = realExec): Promise<boolean> {
  try {
    const r = await exec(docker, ["info", "--format", "{{.ServerVersion}}"], { cwd: process.cwd(), timeoutMs: 10_000 });
    return r.code === 0 && r.stdout.trim().length > 0;
  } catch {
    return false;
  }
}

/** Promise-chain mutex. */
class Mutex {
  private tail: Promise<void> = Promise.resolve();
  async lock<T>(fn: () => Promise<T>): Promise<T> {
    const prev = this.tail;
    let release!: () => void;
    this.tail = new Promise<void>((r) => (release = r));
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

/**
 * One long-lived container per job (ADR-0012). The job's worktree is bind-mounted at the same
 * path, so host paths work unchanged inside the container.
 *
 * Network policy: Docker refuses to attach any network to a `--network none` container, so
 * containers are instead created (not started) on the default bridge network, detached from it,
 * and only then started: they run with nothing but loopback. A command that needs the network
 * attaches the container to a network for its duration and detaches it afterwards:
 *  - "full": the default `bridge` network;
 *  - "egress": `egressNetwork` (default `bridge`) plus proxy env from `egressProxy`. The filtering
 *    proxy is what enforces the allowlist; without a proxy, egress degrades to full (warned once).
 * Because attachment is container-wide, all commands on one container are serialised, so a
 * "none" command never runs while another command has the network attached.
 */
export class DockerSandbox implements Sandbox {
  readonly kind = "docker" as const;
  readonly defaultImage: string;
  readonly docker: string;
  readonly egressProxy?: string;
  readonly egressNetwork: string;
  private readonly exec: ExecFn;
  private readonly warn: (msg: string) => void;
  private readonly locks = new Map<string, Mutex>();
  private warnedNoProxy = false;

  constructor(opts: DockerSandboxOptions = {}) {
    this.defaultImage = opts.defaultImage ?? "node:22-bookworm";
    this.docker = opts.docker ?? "docker";
    this.egressProxy = opts.egressProxy;
    this.egressNetwork = opts.egressNetwork ?? FULL_NETWORK;
    this.exec = opts.exec ?? realExec;
    this.warn = opts.warn ?? ((m) => console.warn(m));
  }

  /** Run a docker CLI command; throws on non-zero exit. */
  private async docker_(args: string[], opts: { timeoutMs?: number } = {}): Promise<ExecResult> {
    const r = await this.exec(this.docker, args, { cwd: process.cwd(), timeoutMs: opts.timeoutMs });
    if (r.code !== 0) {
      throw new Error(`${this.docker} ${args.join(" ")} failed (${r.code}): ${r.stderr.trim() || r.stdout.trim()}`);
    }
    return r;
  }

  private lockFor(container: string): Mutex {
    let m = this.locks.get(container);
    if (!m) this.locks.set(container, (m = new Mutex()));
    return m;
  }

  async runnerFor(job: SandboxJob): Promise<DockerRunner> {
    const name = containerName(job.id);
    const workspace = resolve(job.workspace);
    await this.lockFor(name).lock(async () => {
      const inspect = await this.exec(this.docker, ["inspect", "--format", "{{.State.Running}}", name], { cwd: process.cwd() });
      if (inspect.code !== 0) {
        await this.docker_(
          [
            "create",
            "--init",
            "--name",
            name,
            "--label",
            `${LABEL}=1`,
            "--label",
            `${JOB_LABEL}=${job.id}`,
            "-v",
            `${workspace}:${workspace}`,
            "-w",
            workspace,
            job.image ?? this.defaultImage,
            "sleep",
            "infinity",
          ],
          { timeoutMs: 15 * 60_000 }, // may include an image pull
        );
        try {
          await this.docker_(["network", "disconnect", FULL_NETWORK, name]);
          await this.docker_(["start", name]);
        } catch (err) {
          await this.exec(this.docker, ["rm", "-f", name], { cwd: process.cwd() });
          throw err;
        }
        return;
      }
      // A crash mid-command can leave a network attached; every reuse starts isolated.
      for (const net of new Set([FULL_NETWORK, this.egressNetwork])) {
        await this.exec(this.docker, ["network", "disconnect", "-f", net, name], { cwd: process.cwd() });
      }
      if (inspect.stdout.trim() !== "true") await this.docker_(["start", name]);
    });
    return new DockerRunner(this, name, workspace, job.egressAllowlist ?? []);
  }

  async release(jobId: string): Promise<void> {
    const name = containerName(jobId);
    await this.lockFor(name).lock(async () => {
      const r = await this.exec(this.docker, ["rm", "-f", name], { cwd: process.cwd() });
      if (r.code !== 0 && !/no such container/i.test(r.stderr)) {
        throw new Error(`${this.docker} rm -f ${name} failed (${r.code}): ${r.stderr.trim()}`);
      }
    });
    this.locks.delete(name);
  }

  async orphans(activeJobIds: string[]): Promise<string[]> {
    const r = await this.docker_(["ps", "-a", "--filter", `label=${LABEL}=1`, "--format", `{{.Label "${JOB_LABEL}"}}`]);
    const active = new Set(activeJobIds);
    const ids = r.stdout
      .split("\n")
      .map((l) => l.trim())
      .filter((l) => l.length > 0 && !active.has(l));
    return [...new Set(ids)];
  }

  /** @internal Used by DockerRunner. */
  async _run(container: string, allowlist: string[], cmd: string, args: string[], opts: RunOptions): Promise<ExecResult> {
    const network = opts.network ?? "none";
    const env: Record<string, string> = { ...opts.env };
    let attach: string | undefined;
    if (network === "full") attach = FULL_NETWORK;
    if (network === "egress") {
      attach = this.egressNetwork;
      if (this.egressProxy) {
        const noProxy = ["localhost", "127.0.0.1", "::1"].join(",");
        for (const k of ["HTTP_PROXY", "HTTPS_PROXY", "http_proxy", "https_proxy"]) env[k] ??= this.egressProxy;
        for (const k of ["NO_PROXY", "no_proxy"]) env[k] ??= noProxy;
        if (allowlist.length) env.CODEPLANT_EGRESS_ALLOWLIST ??= allowlist.join(",");
      } else if (!this.warnedNoProxy) {
        this.warnedNoProxy = true;
        this.warn("codeplant: no egress proxy configured; network policy \"egress\" is treated as \"full\"");
      }
    }

    const execArgs = ["exec", "-w", opts.cwd];
    for (const [k, v] of Object.entries(env)) execArgs.push("-e", `${k}=${v}`);
    execArgs.push(container);
    if (opts.timeoutMs) {
      // Belt and braces: the in-container timeout kills the command even if the docker CLI client
      // is killed first (which would otherwise leave the exec running). `-s KILL` works with both
      // GNU coreutils and busybox; the image must provide `timeout`.
      execArgs.push("timeout", "-s", "KILL", String(Math.max(1, Math.ceil(opts.timeoutMs / 1000))));
    }
    if (opts.shell) execArgs.push("sh", "-c", [cmd, ...args].join(" "));
    else execArgs.push(cmd, ...args);

    return this.lockFor(container).lock(async () => {
      if (attach) await this.docker_(["network", "connect", attach, container]);
      try {
        return await this.exec(this.docker, execArgs, {
          cwd: process.cwd(),
          timeoutMs: opts.timeoutMs ? opts.timeoutMs + 5_000 : undefined,
          maxOutput: opts.maxOutput,
          ...(opts.onLine ? { onLine: opts.onLine } : {}),
        });
      } finally {
        if (attach) await this.docker_(["network", "disconnect", "-f", attach, container]);
      }
    });
  }
}

export class DockerRunner implements CommandRunner {
  readonly kind = "docker" as const;

  constructor(
    private readonly sandbox: DockerSandbox,
    readonly container: string,
    readonly workspace: string,
    private readonly allowlist: string[],
  ) {}

  async run(cmd: string, args: string[], opts: RunOptions): Promise<ExecResult> {
    const cwd = resolve(this.workspace, opts.cwd);
    const rel = relative(this.workspace, cwd);
    if (rel === ".." || rel.startsWith(`..${sep}`) || isAbsolute(rel)) {
      throw new Error(`cwd ${opts.cwd} is outside the job workspace ${this.workspace}`);
    }
    return this.sandbox._run(this.container, this.allowlist, cmd, args, { ...opts, cwd });
  }
}
