import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { AgentDriver, AgentRunRequest, AgentRunResult, StationName } from "../src/drivers/types.js";
import type {
  BacklogTicket,
  RepoAccess,
  ChangeRequest,
  ChangeRequestInfo,
  Comment,
  Forge,
  LabelTarget,
  MergedChangeRequest,
  MergeOptions,
  MergeResult,
  Ticket,
  TriggeredTicket,
} from "../src/forge/types.js";
import { git } from "../src/util/exec.js";
import { isOn } from "../src/flags.js";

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
  test_select: node test/run.mjs {tag}
  coverage: false
protected_paths: ["db/**"]
`;

export const SAMPLE_REPO: Record<string, string> = {
  ".codeplant/recipe.yml": RECIPE,
  "README.md": "# sample\n",
  "src/math.mjs": "export function add(a, b) {\n  return a + b;\n}\n",
  "test/add.test.mjs": 'import { add } from "../src/math.mjs";\nif (add(2, 3) !== 5) throw new Error("add is broken");\n',
  "test/run.mjs": `import { readdirSync, readFileSync } from "node:fs";
let failed = 0;
const tag = process.argv[2];
const dir = new URL(".", import.meta.url);
const files = readdirSync(dir, { recursive: true }).map(String).filter((f) => f.endsWith(".test.mjs")).sort();
let ran = 0;
for (const f of files) {
  if (tag && !readFileSync(new URL(f, dir), "utf8").includes(tag)) continue;
  ran++;
  try {
    await import(new URL(f, dir));
    console.log("ok", f);
  } catch (e) {
    failed++;
    console.log("FAIL", f, e.message);
  }
}
if (tag && !ran) {
  console.log("no tests match", tag);
  process.exit(1);
}
process.exit(failed ? 1 : 0);
`,
};

interface FakeTicket extends Ticket {
  labeledBy: string | null;
  labeledAt: string | null;
  state: "open" | "closed";
}

export interface FakeChangeRequest {
  number: number;
  head: string;
  base: string;
  title: string;
  body: string;
  state: "open" | "closed" | "merged";
  labels: string[];
  mergedSha?: string;
}

/** In-memory forge with the same contract as the real adapters. Pass `origin` to resolve head SHAs from a bare repo. */
export class FakeForge implements Forge {
  readonly kind = "github" as const;
  readonly tickets = new Map<number, FakeTicket>();
  readonly comments: (Comment & { ticket: number })[] = [];
  readonly crComments: (Comment & { cr: number })[] = [];
  readonly changeRequests: FakeChangeRequest[] = [];
  readonly merged: MergedChangeRequest[] = [];
  readonly mergeCalls: { number: number; expectedHeadSha: string }[] = [];
  /** The method and commit fields of every mergeChangeRequest call, in order. */
  readonly mergeOptions: { number: number; method: MergeOptions["method"]; commit?: MergeOptions["commit"] }[] = [];
  /** Every closeTicket call, in order, so tests can assert "closed exactly once". */
  readonly closedTickets: number[] = [];
  /** Every linkSubIssue call, in order. */
  readonly subIssueLinks: { parent: number; child: number }[] = [];
  /** Every closeTicketNotPlanned call, in order. */
  readonly closedNotPlanned: number[] = [];
  commitToCr = new Map<string, number[]>();
  /** Switches for access checks (`codeplant doctor`). */
  badToken = false;
  repoMissing = false;
  readonly repoLabels = new Set<string>(["codeplant"]);
  /** Login currentUser returns; null makes currentUser throw. */
  tokenUser: string | null = "octocat";
  /** Make createLabel throw. */
  failCreateLabel = false;
  /** Descriptions of labels created with createLabel, by name. */
  readonly labelDescriptions = new Map<string, string>();
  /** Count of checkRepoAccess and labelExists calls. */
  accessCalls = 0;
  private nextId = 100;

  constructor(
    private readonly repo = "acme/app",
    readonly origin?: string,
  ) {}

  addTicket(number: number, title: string, body: string, labeledBy: string | null, label = "codeplant", extraLabels: string[] = []): void {
    this.tickets.set(number, { number, title, body, author: "reporter", url: `https://example.test/${number}`, labels: [label, ...extraLabels], labeledBy, labeledAt: new Date().toISOString(), state: "open" });
  }

  /** Apply the trigger label again: a new label event by `by` at `at`. */
  relabel(number: number, by: string | null, at = new Date().toISOString(), label = "codeplant"): void {
    const t = this.tickets.get(number);
    if (!t) throw new Error(`no ticket ${number}`);
    if (!t.labels.includes(label)) t.labels.push(label);
    t.labeledBy = by;
    t.labeledAt = at;
  }

  comment(ticket: number, author: string, body: string): number {
    const id = this.nextId++;
    this.comments.push({ id, ticket, author, body, createdAt: new Date().toISOString() });
    return id;
  }

  crComment(cr: number, author: string, body: string): number {
    const id = this.nextId++;
    this.crComments.push({ id, cr, author, body, createdAt: new Date().toISOString() });
    return id;
  }

  commentsOn(ticket: number): (Comment & { ticket: number })[] {
    return this.comments.filter((c) => c.ticket === ticket);
  }

  ticketRef(number: number): string {
    return `github:${this.repo}#${number}`;
  }

  async findTriggeredTickets(label: string): Promise<TriggeredTicket[]> {
    return [...this.tickets.values()].filter((t) => t.labels.includes(label)).map((t) => ({
      number: t.number,
      triggeredBy: t.labeledBy,
      triggeredAt: t.labeledAt,
      ...(isOn("ticket_priority") ? { labels: [...t.labels] } : {}),
    }));
  }

  /** Open tickets without `label` (the production plan backlog). */
  async listBacklog(label: string): Promise<BacklogTicket[]> {
    return [...this.tickets.values()]
      .filter((t) => t.state === "open" && !t.labels.includes(label))
      .map((t) => ({ number: t.number, title: t.title, url: t.url }));
  }

  /** Adds an open ticket without the trigger label (a backlog issue). */
  addBacklogTicket(number: number, title: string, labels: string[] = []): void {
    this.tickets.set(number, { number, title, body: "", author: "reporter", url: `https://example.test/${number}`, labels: [...labels], labeledBy: null, labeledAt: null, state: "open" });
  }

  async getTicket(number: number): Promise<Ticket> {
    const t = this.tickets.get(number);
    if (!t) throw new Error(`no ticket ${number}`);
    return { number: t.number, title: t.title, body: t.body, author: t.author, url: t.url, labels: [...t.labels] };
  }

  async listComments(number: number, afterId: number): Promise<Comment[]> {
    return this.commentsOn(number)
      .filter((c) => c.id > afterId)
      .map(({ ticket: _t, ...c }) => c);
  }

  async postComment(number: number, body: string): Promise<number> {
    return this.comment(number, "codeplant-bot", body);
  }

  async closeTicket(number: number): Promise<void> {
    const t = this.tickets.get(number);
    if (!t) throw new Error(`no ticket ${number}`);
    this.closedTickets.push(number);
    t.state = "closed";
  }

  /** Adds an open ticket with the next free number (no trigger-label event, like a bot-created issue). */
  async createTicket(input: { title: string; body: string; labels: string[] }): Promise<Ticket> {
    const number = Math.max(0, ...this.tickets.keys()) + 1;
    this.tickets.set(number, { number, title: input.title, body: input.body, author: "codeplant-bot", url: `https://example.test/${number}`, labels: [...input.labels], labeledBy: null, labeledAt: null, state: "open" });
    return this.getTicket(number);
  }

  async linkSubIssue(parent: number, child: number): Promise<void> {
    if (!this.tickets.has(parent)) throw new Error(`no ticket ${parent}`);
    if (!this.tickets.has(child)) throw new Error(`no ticket ${child}`);
    this.subIssueLinks.push({ parent, child });
  }

  async closeTicketNotPlanned(number: number): Promise<void> {
    const t = this.tickets.get(number);
    if (!t) throw new Error(`no ticket ${number}`);
    this.closedNotPlanned.push(number);
    t.state = "closed";
  }

  async openChangeRequest(input: { head: string; base: string; title: string; body: string }): Promise<ChangeRequest> {
    const number = 500 + this.changeRequests.length;
    this.changeRequests.push({ number, ...input, state: "open", labels: [] });
    return { number, url: `https://example.test/pull/${number}` };
  }

  cr(number: number): FakeChangeRequest {
    const cr = this.changeRequests.find((c) => c.number === number);
    if (!cr) throw new Error(`no change request ${number}`);
    return cr;
  }

  private async headOf(cr: FakeChangeRequest): Promise<string> {
    if (!this.origin) return "0".repeat(40);
    return git(this.origin, "rev-parse", `refs/heads/${cr.head}`);
  }

  async getChangeRequest(number: number): Promise<ChangeRequestInfo> {
    const cr = this.cr(number);
    return {
      number,
      url: `https://example.test/pull/${number}`,
      state: cr.state,
      headSha: await this.headOf(cr),
      headRef: cr.head,
      baseRef: cr.base,
      author: "codeplant-bot",
      title: cr.title,
    };
  }

  /** Simulates a human who edits the change request title on the forge. */
  setChangeRequestTitle(number: number, title: string): void {
    this.cr(number).title = title;
  }

  async updateChangeRequestBody(number: number, body: string): Promise<void> {
    this.cr(number).body = body;
  }

  async listChangeRequestComments(number: number, afterId: number): Promise<Comment[]> {
    return this.crComments.filter((c) => c.cr === number && c.id > afterId).map(({ cr: _c, ...c }) => c);
  }

  async postChangeRequestComment(number: number, body: string): Promise<number> {
    return this.crComment(number, "codeplant-bot", body);
  }

  /** Merges for real in the bare origin (via a temp clone) so later batches see the new base. */
  async mergeChangeRequest(number: number, opts: MergeOptions): Promise<MergeResult> {
    this.mergeCalls.push({ number, expectedHeadSha: opts.expectedHeadSha });
    this.mergeOptions.push({ number, method: opts.method, ...(opts.commit ? { commit: opts.commit } : {}) });
    const cr = this.cr(number);
    if (cr.state !== "open") return { merged: false, message: `change request is ${cr.state}` };
    const head = await this.headOf(cr);
    if (this.origin && head !== opts.expectedHeadSha) return { merged: false, message: "head moved" };
    let sha: string | undefined;
    if (this.origin) {
      const tmp = tempDir("codeplant-merge-");
      await git(tmp, "clone", "--quiet", this.origin, "w");
      const w = join(tmp, "w");
      await git(w, ...ID, "merge", "--no-ff", "--no-edit", `origin/${cr.head}`);
      await git(w, "push", "--quiet", "origin", `HEAD:${cr.base}`);
      sha = await git(w, "rev-parse", "HEAD");
    }
    cr.state = "merged";
    cr.mergedSha = sha;
    this.merged.push({ number, title: cr.title, body: cr.body, author: "codeplant-bot", mergedAt: new Date().toISOString(), headRef: cr.head, mergeSha: sha ?? null });
    return { merged: true, sha };
  }

  async changeRequestsForCommit(sha: string): Promise<number[]> {
    return this.commitToCr.get(sha) ?? [];
  }

  async listMergedChangeRequests(since: Date): Promise<MergedChangeRequest[]> {
    return this.merged.filter((m) => new Date(m.mergedAt) >= since);
  }

  async addLabels(target: LabelTarget, labels: string[]): Promise<void> {
    const list = target.kind === "ticket" ? this.tickets.get(target.number)?.labels : this.cr(target.number).labels;
    for (const l of labels) if (list && !list.includes(l)) list.push(l);
  }

  async removeLabel(target: LabelTarget, label: string): Promise<void> {
    const list = target.kind === "ticket" ? this.tickets.get(target.number)?.labels : this.cr(target.number).labels;
    if (list?.includes(label)) list.splice(list.indexOf(label), 1);
  }

  async checkRepoAccess(): Promise<RepoAccess> {
    this.accessCalls++;
    if (this.badToken) return { status: "bad_token", message: "Bad credentials" };
    if (this.repoMissing) return { status: "no_repo", message: "Not Found" };
    return { status: "ok" };
  }

  async labelExists(name: string): Promise<boolean> {
    this.accessCalls++;
    return this.repoLabels.has(name);
  }

  async currentUser(): Promise<string> {
    if (this.tokenUser === null) throw new Error("Bad credentials");
    return this.tokenUser;
  }

  async createLabel(name: string, opts: { color: string; description: string }): Promise<void> {
    if (this.failCreateLabel) throw new Error(`cannot create label "${name}"`);
    this.repoLabels.add(name);
    this.labelDescriptions.set(name, opts.description);
  }
}

export interface ScriptContext {
  workspace: string;
  station: StationName;
  brief: string;
  /** 1-based count of runs of this station so far. */
  run: number;
  write(path: string, content: string): void;
  /** Report one agent output message, like a real driver does through onActivity. */
  emit(action?: string): void;
}

/** Agent stand-in: each station is a function that writes files, like a real agent would. */
export class ScriptedDriver implements AgentDriver {
  readonly name = "scripted";
  readonly calls: StationName[] = [];

  /** A handler may return a promise; `run()` waits for it (tests use this to block a station). */
  constructor(private readonly script: Partial<Record<StationName, (ctx: ScriptContext) => void | Promise<void>>>) {}

  async run(req: AgentRunRequest): Promise<AgentRunResult> {
    this.calls.push(req.station);
    const handler = this.script[req.station];
    if (!handler) throw new Error(`no script for station ${req.station}`);
    const brief = readFileSync(join(req.workspace, ".codeplant/in/brief.md"), "utf8");
    await handler({
      workspace: req.workspace,
      station: req.station,
      brief,
      run: this.calls.filter((s) => s === req.station).length,
      write: (path, content) => writeFiles(req.workspace, { [path]: content }),
      emit: (action = "running") => req.onActivity?.({ at: new Date().toISOString(), action }),
    });
    return { exitCode: 0, timedOut: false, durationMs: 1, costUsd: 0.01 };
  }
}
