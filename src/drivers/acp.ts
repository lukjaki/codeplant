import { spawn, type ChildProcess } from "node:child_process";
import { appendFileSync, existsSync, mkdirSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import { isOn } from "../flags.js";
import { activityOnLine, describeAcpUpdate } from "./activity.js";
import { stationPrompt, type AgentDriver, type AgentRunRequest, type AgentRunResult } from "./types.js";

export interface AcpOptions {
  /** The ACP agent (or adapter) binary, e.g. `claude-code-acp` or `gemini`. */
  command: string;
  args: string[];
}

/** ACP protocol version this client speaks. */
export const ACP_PROTOCOL_VERSION = 1;

type Json = null | boolean | number | string | Json[] | { [key: string]: Json };
interface RpcMessage {
  jsonrpc?: string;
  id?: number | string | null;
  method?: string;
  params?: unknown;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

// JSON-RPC 2.0 error codes.
const METHOD_NOT_FOUND = -32601;
const INVALID_PARAMS = -32602;
const INTERNAL_ERROR = -32603;

/** Tool kinds (ACP `ToolKind`) a station may be allowed to run when the agent asks for permission. */
const READ_KINDS = new Set(["read", "search", "think"]);
const IMPLEMENT_KINDS = new Set(["read", "search", "think", "edit", "delete", "move", "execute"]);

interface PermissionOption {
  optionId: string;
  kind?: string;
  name?: string;
}
interface PermissionParams {
  toolCall?: { kind?: string; locations?: { path?: string }[] };
  options?: PermissionOption[];
}

/**
 * Drives any agent that speaks the Agent Client Protocol (JSON-RPC 2.0, newline-delimited, over
 * the agent's stdio). codeplant is the client: it opens one session, sends the station prompt and
 * serves the agent's file-system and permission requests, confined to the workspace.
 */
export class AcpDriver implements AgentDriver {
  readonly name = "acp";

  constructor(private readonly opts: AcpOptions) {}

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    if (req.runner?.kind === "docker") {
      throw new Error("ACP driver not supported inside docker yet: use a CLI driver (claude-code, codex) for sandboxed jobs");
    }
    return new AcpSession(this.opts, req).run();
  }
}

class AcpSession {
  private child!: ChildProcess;
  private nextId = 1;
  private readonly pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private sessionId: string | undefined;
  private costUsd: number | undefined;
  private readonly workspace: string;
  private readonly outDir: string;
  private exited: Promise<number | null> | undefined;
  /** Reports each stdout line as agent activity (flag `factory_activity`). */
  private readonly reportLine: ((line: string) => void) | undefined;

  constructor(
    private readonly opts: AcpOptions,
    private readonly req: AgentRunRequest,
  ) {
    this.workspace = realpathOrSelf(resolve(req.workspace));
    this.outDir = join(this.workspace, ".codeplant", "out");
    const onActivity = isOn("factory_activity") ? req.onActivity : undefined;
    this.reportLine = onActivity ? activityOnLine(onActivity, describeAcpUpdate) : undefined;
  }

  async run(): Promise<AgentRunResult> {
    const started = Date.now();
    mkdirSync(dirname(this.req.logPath), { recursive: true });
    writeFileSync(this.req.logPath, `# acp: ${this.opts.command} ${this.opts.args.join(" ")}\n`);

    this.child = spawn(this.opts.command, this.opts.args, {
      cwd: this.req.workspace,
      env: { ...process.env, ...this.req.env },
      stdio: ["pipe", "pipe", "pipe"],
    });
    const spawnError = new Promise<never>((_, reject) => this.child.once("error", reject));
    spawnError.catch(() => {});
    this.exited = new Promise((res) => this.child.once("close", (code) => res(code)));
    this.exited.then((code) => {
      this.log(`# agent exited (${code})`);
      for (const p of this.pending.values()) p.reject(new Error(`agent exited (${code}) before answering`));
      this.pending.clear();
    });

    this.child.stderr!.setEncoding("utf8");
    this.child.stderr!.on("data", (chunk: string) => this.log(`! ${chunk.trimEnd()}`));
    this.child.stdin!.on("error", () => {}); // agent gone; handled through "close"
    let buffer = "";
    this.child.stdout!.setEncoding("utf8");
    this.child.stdout!.on("data", (chunk: string) => {
      buffer += chunk;
      let nl: number;
      while ((nl = buffer.indexOf("\n")) >= 0) {
        const line = buffer.slice(0, nl).trim();
        buffer = buffer.slice(nl + 1);
        if (line) this.onLine(line);
      }
    });

    let timer: NodeJS.Timeout | undefined;
    const timeout = new Promise<"timeout">((res) => {
      timer = setTimeout(() => res("timeout"), this.req.timeoutMs);
    });

    let outcome: "done" | "timeout" | "error";
    try {
      const r = await Promise.race([this.converse(), timeout, spawnError]);
      outcome = r === "timeout" ? "timeout" : "done";
    } catch (err) {
      if (isSpawnError(err)) {
        clearTimeout(timer);
        throw new Error(`could not start ACP agent "${this.opts.command}": ${(err as Error).message}`);
      }
      this.log(`# error: ${(err as Error).message}`);
      outcome = "error";
    } finally {
      clearTimeout(timer);
    }

    if (outcome === "timeout") {
      this.log(`# timed out after ${this.req.timeoutMs}ms`);
      if (this.sessionId) this.send({ jsonrpc: "2.0", method: "session/cancel", params: { sessionId: this.sessionId } });
    }
    const code = await this.stop();
    return {
      exitCode: outcome === "done" ? 0 : code,
      timedOut: outcome === "timeout",
      durationMs: Date.now() - started,
      costUsd: this.costUsd,
    };
  }

  /** initialize → session/new → session/prompt; resolves with the stop reason. */
  private async converse(): Promise<string> {
    const init = (await this.request("initialize", {
      protocolVersion: ACP_PROTOCOL_VERSION,
      clientCapabilities: { fs: { readTextFile: true, writeTextFile: true }, terminal: false },
      clientInfo: { name: "codeplant", version: "0.0.1" },
    })) as { protocolVersion?: number } | null;
    if (init && typeof init.protocolVersion === "number" && init.protocolVersion !== ACP_PROTOCOL_VERSION) {
      this.log(`# warning: agent speaks ACP protocol version ${init.protocolVersion}`);
    }
    const session = (await this.request("session/new", { cwd: this.workspace, mcpServers: [] })) as {
      sessionId?: string;
    } | null;
    if (!session?.sessionId) throw new Error("session/new returned no sessionId");
    this.sessionId = session.sessionId;
    if (this.req.model) this.log(`# note: model override "${this.req.model}" is not part of ACP; ignored`);
    const result = (await this.request("session/prompt", {
      sessionId: this.sessionId,
      prompt: [{ type: "text", text: stationPrompt(this.req.station) }],
    })) as { stopReason?: string } | null;
    const stopReason = result?.stopReason ?? "unknown";
    this.log(`# stopReason: ${stopReason}`);
    return stopReason;
  }

  /** End the agent: close stdin, then SIGTERM, then SIGKILL. Returns its exit code. */
  private async stop(): Promise<number | null> {
    const exited = this.exited!;
    if (this.child.exitCode !== null || this.child.signalCode !== null) return exited;
    this.child.stdin!.end();
    const grace = (ms: number) => new Promise<"wait">((res) => setTimeout(() => res("wait"), ms).unref());
    if ((await Promise.race([exited, grace(500)])) !== "wait") return exited;
    this.child.kill("SIGTERM");
    if ((await Promise.race([exited, grace(3_000)])) !== "wait") return exited;
    this.child.kill("SIGKILL");
    return exited;
  }

  private request(method: string, params: unknown): Promise<unknown> {
    const id = this.nextId++;
    return new Promise((res, rej) => {
      this.pending.set(id, { resolve: res, reject: rej });
      this.send({ jsonrpc: "2.0", id, method, params });
    });
  }

  private send(msg: RpcMessage): void {
    const line = JSON.stringify(msg);
    this.log(`> ${line}`);
    if (this.child.stdin!.writable) this.child.stdin!.write(line + "\n");
  }

  private log(line: string): void {
    try {
      appendFileSync(this.req.logPath, line + "\n");
    } catch {
      // Logging must never break the run.
    }
  }

  private onLine(line: string): void {
    this.log(`< ${line}`);
    this.reportLine?.(line);
    let msg: RpcMessage;
    try {
      msg = JSON.parse(line) as RpcMessage;
    } catch {
      return; // not JSON-RPC (stray output); logged above
    }
    if (!msg || typeof msg !== "object") return;
    if (typeof msg.method === "string") {
      if (msg.id === undefined || msg.id === null) this.onNotification(msg.method, msg.params);
      else void this.onRequest(msg.id, msg.method, msg.params);
      return;
    }
    if (typeof msg.id === "number" && this.pending.has(msg.id)) {
      const p = this.pending.get(msg.id)!;
      this.pending.delete(msg.id);
      if (msg.error) p.reject(new Error(`agent error ${msg.error.code}: ${msg.error.message}`));
      else p.resolve(msg.result ?? null);
    }
  }

  private onNotification(method: string, params: unknown): void {
    if (method !== "session/update") return; // unknown notifications are logged and ignored
    const update = (params as { update?: Record<string, unknown> } | undefined)?.update;
    // Newer agents may report usage; only USD costs count.
    if (update?.sessionUpdate === "usage_update") {
      const cost = update.cost as { amount?: unknown; currency?: unknown } | undefined;
      if (cost && typeof cost.amount === "number" && (cost.currency ?? "USD") === "USD") this.costUsd = cost.amount;
    }
  }

  private async onRequest(id: number | string, method: string, params: unknown): Promise<void> {
    try {
      const result = this.handle(method, (params ?? {}) as Record<string, unknown>);
      this.send({ jsonrpc: "2.0", id, result: result as Json });
    } catch (err) {
      const code = err instanceof RpcError ? err.code : INTERNAL_ERROR;
      this.send({ jsonrpc: "2.0", id, error: { code, message: (err as Error).message } });
    }
  }

  private handle(method: string, params: Record<string, unknown>): unknown {
    switch (method) {
      case "session/request_permission":
        return this.permission(params as PermissionParams);
      case "fs/read_text_file": {
        const path = this.confine(params.path, "read");
        if (!existsSync(path)) throw new RpcError(INVALID_PARAMS, `no such file: ${String(params.path)}`);
        let content = readFileSync(path, "utf8");
        const line = typeof params.line === "number" ? params.line : undefined;
        const limit = typeof params.limit === "number" ? params.limit : undefined;
        if (line !== undefined || limit !== undefined) {
          const start = Math.max(0, (line ?? 1) - 1);
          const lines = content.split("\n");
          content = lines.slice(start, limit !== undefined ? start + limit : undefined).join("\n");
        }
        return { content };
      }
      case "fs/write_text_file": {
        const path = this.confine(params.path, "write");
        if (typeof params.content !== "string") throw new RpcError(INVALID_PARAMS, "content must be a string");
        mkdirSync(dirname(path), { recursive: true });
        writeFileSync(path, params.content);
        return null;
      }
      default:
        throw new RpcError(METHOD_NOT_FOUND, `method not supported by codeplant: ${method}`);
    }
  }

  /** Pick an allow option for tool kinds this station may use, a reject option otherwise. */
  private permission(params: PermissionParams): unknown {
    const options = params.options ?? [];
    const kind = params.toolCall?.kind ?? "other";
    let allowed = this.req.readOnly ? READ_KINDS.has(kind) : IMPLEMENT_KINDS.has(kind);
    // Read-only stations may still edit their own outputs under .codeplant/out/.
    if (this.req.readOnly && kind === "edit") {
      const paths = (params.toolCall?.locations ?? []).map((l) => l.path).filter((p): p is string => !!p);
      allowed = paths.length > 0 && paths.every((p) => this.inside(p, this.outDir));
    }
    const pick = (kinds: string[]) => {
      for (const k of kinds) {
        const o = options.find((opt) => opt.kind === k);
        if (o) return o;
      }
      return undefined;
    };
    const option = allowed ? pick(["allow_once", "allow_always"]) : pick(["reject_once", "reject_always"]);
    this.log(`# permission ${kind}: ${allowed ? "allow" : "reject"}${option ? ` (${option.optionId})` : ""}`);
    if (!option) return { outcome: { outcome: "cancelled" } };
    return { outcome: { outcome: "selected", optionId: option.optionId } };
  }

  /** Resolve a path from the agent and make sure it stays inside the allowed area. */
  private confine(raw: unknown, mode: "read" | "write"): string {
    if (typeof raw !== "string" || raw === "") throw new RpcError(INVALID_PARAMS, "path must be a non-empty string");
    const root = mode === "write" && this.req.readOnly ? this.outDir : this.workspace;
    const path = isAbsolute(raw) ? resolve(raw) : resolve(this.workspace, raw);
    if (!this.inside(path, root)) {
      const where = root === this.outDir ? ".codeplant/out/ (read-only station)" : "the workspace";
      throw new RpcError(INVALID_PARAMS, `access denied: ${raw} is outside ${where}`);
    }
    return path;
  }

  /** True if `path` (after resolving symlinks of its existing part) is `root` or below it. */
  private inside(path: string, root: string): boolean {
    const real = realpathOfExisting(isAbsolute(path) ? resolve(path) : resolve(this.workspace, path));
    const rel = relative(root, real);
    return rel === "" || (!rel.startsWith(".." + sep) && rel !== ".." && !isAbsolute(rel));
  }
}

function isSpawnError(err: unknown): boolean {
  return !!err && typeof err === "object" && "syscall" in err && String((err as { syscall: unknown }).syscall).startsWith("spawn");
}

function realpathOrSelf(p: string): string {
  try {
    return realpathSync(p);
  } catch {
    return p;
  }
}

/** realpath of the deepest existing ancestor, with the missing tail appended. */
function realpathOfExisting(p: string): string {
  let head = p;
  const tail: string[] = [];
  while (!existsSync(head)) {
    const parent = dirname(head);
    if (parent === head) return p;
    tail.unshift(head.slice(parent.length).replace(/^[/\\]+/, ""));
    head = parent;
  }
  return join(realpathOrSelf(head), ...tail);
}
