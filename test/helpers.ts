import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDriver, AgentRunRequest, AgentRunResult, StationName } from "../src/drivers/types.js";
import type { ChangeRequest, Comment, Forge, MergedChangeRequest, Ticket, TriggeredTicket } from "../src/forge/types.js";
import { git } from "../src/util/exec.js";

export function tempDir(prefix = "codeplant-test-"): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

export function writeFiles(root: string, files: Record<string, string>): void {
  for (const [path, content] of Object.entries(files)) {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), content);
  }
}

const ID = ["-c", "user.name=test", "-c", "user.email=test@example.com"];

/** A bare "origin" plus a local clone with an initial commit on main. */
export async function makeRepo(root: string, files: Record<string, string>): Promise<{ origin: string; local: string }> {
  const origin = join(root, "origin.git");
  const local = join(root, "local");
  mkdirSync(origin);
  await git(origin, "init", "--quiet", "--bare", "-b", "main");
  await git(root, "clone", "--quiet", origin, local);
  writeFiles(local, files);
  await git(local, "add", "-A");
  await git(local, ...ID, "commit", "--quiet", "-m", "initial");
  await git(local, "push", "--quiet", "origin", "HEAD:main");
  return { origin, local };
}

export const RECIPE = `contract: codeplant/0.1
commands:
  install: false
  build: false
  typecheck: false
  lint: false
  format_check: false
  test: node test/run.mjs
protected_paths: ["db/**"]
`;

export const SAMPLE_REPO: Record<string, string> = {
  ".codeplant/recipe.yml": RECIPE,
  "README.md": "# sample\n",
  "src/math.mjs": "export function add(a, b) {\n  return a + b;\n}\n",
  "test/add.test.mjs": 'import { add } from "../src/math.mjs";\nif (add(2, 3) !== 5) throw new Error("add is broken");\n',
  "test/run.mjs": `import { readdirSync } from "node:fs";
let failed = 0;
for (const f of readdirSync(new URL(".", import.meta.url)).filter((f) => f.endsWith(".test.mjs")).sort()) {
  try {
    await import(new URL(f, import.meta.url));
    console.log("ok", f);
  } catch (e) {
    failed++;
    console.log("FAIL", f, e.message);
  }
}
process.exit(failed ? 1 : 0);
`,
};

interface FakeTicket extends Ticket {
  labels: string[];
  labeledBy: string | null;
}

/** In-memory forge with the same contract as the GitHub adapter. */
export class FakeForge implements Forge {
  readonly tickets = new Map<number, FakeTicket>();
  readonly comments: (Comment & { ticket: number })[] = [];
  readonly changeRequests: { number: number; head: string; base: string; title: string; body: string }[] = [];
  readonly merged: MergedChangeRequest[] = [];
  private nextId = 100;

  constructor(private readonly repo = "acme/app") {}

  addTicket(number: number, title: string, body: string, labeledBy: string | null, label = "codeplant"): void {
    this.tickets.set(number, { number, title, body, author: "reporter", url: `https://example.test/${number}`, labels: [label], labeledBy });
  }

  comment(ticket: number, author: string, body: string): number {
    const id = this.nextId++;
    this.comments.push({ id, ticket, author, body, createdAt: new Date().toISOString() });
    return id;
  }

  commentsOn(ticket: number): (Comment & { ticket: number })[] {
    return this.comments.filter((c) => c.ticket === ticket);
  }

  ticketRef(number: number): string {
    return `github:${this.repo}#${number}`;
  }

  async findTriggeredTickets(label: string): Promise<TriggeredTicket[]> {
    return [...this.tickets.values()].filter((t) => t.labels.includes(label)).map((t) => ({ number: t.number, triggeredBy: t.labeledBy }));
  }

  async getTicket(number: number): Promise<Ticket> {
    const t = this.tickets.get(number);
    if (!t) throw new Error(`no ticket ${number}`);
    return { number: t.number, title: t.title, body: t.body, author: t.author, url: t.url };
  }

  async listComments(number: number, afterId: number): Promise<Comment[]> {
    return this.commentsOn(number)
      .filter((c) => c.id > afterId)
      .map(({ ticket: _t, ...c }) => c);
  }

  async postComment(number: number, body: string): Promise<number> {
    return this.comment(number, "codeplant-bot", body);
  }

  async openChangeRequest(input: { head: string; base: string; title: string; body: string }): Promise<ChangeRequest> {
    const number = 500 + this.changeRequests.length;
    this.changeRequests.push({ number, ...input });
    return { number, url: `https://example.test/pull/${number}` };
  }

  async listMergedChangeRequests(since: Date): Promise<MergedChangeRequest[]> {
    return this.merged.filter((m) => new Date(m.mergedAt) >= since);
  }
}

export interface ScriptContext {
  workspace: string;
  brief: string;
  /** 1-based count of runs of this station so far. */
  run: number;
  write(path: string, content: string): void;
}

/** Agent stand-in: each station is a function that writes files, like a real agent would. */
export class ScriptedDriver implements AgentDriver {
  readonly name = "scripted";
  readonly calls: StationName[] = [];

  constructor(private readonly script: Partial<Record<StationName, (ctx: ScriptContext) => void>>) {}

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    this.calls.push(req.station);
    const handler = this.script[req.station];
    if (!handler) throw new Error(`no script for station ${req.station}`);
    const brief = readFileSync(join(req.workspace, ".codeplant/in/brief.md"), "utf8");
    handler({
      workspace: req.workspace,
      brief,
      run: this.calls.filter((s) => s === req.station).length,
      write: (path, content) => writeFiles(req.workspace, { [path]: content }),
    });
    return { exitCode: 0, timedOut: false, durationMs: 1, costUsd: 0.01 };
  }
}
