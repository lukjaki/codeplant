/** Forge-neutral types. The core never sees GitHub- or GitLab-specific shapes (ADR-0004). */

export type ForgeKind = "github" | "gitlab";

export interface Ticket {
  number: number;
  title: string;
  body: string;
  author: string;
  url: string;
  labels: string[];
}

export interface TriggeredTicket {
  number: number;
  /** Login of whoever applied the trigger label, if known. */
  triggeredBy: string | null;
  /** When the trigger label was last applied (ISO 8601), if known. */
  triggeredAt: string | null;
  /** The ticket's labels from the list response (flag `ticket_priority`; absent with the flag off). */
  labels?: string[];
}

/** An open ticket without the trigger label (flag `production_plan`). */
export interface BacklogTicket {
  number: number;
  title: string;
  url: string;
}

export interface Comment {
  id: number;
  author: string;
  body: string;
  createdAt: string;
}

export interface ChangeRequest {
  number: number;
  url: string;
}

export interface ChangeRequestInfo extends ChangeRequest {
  state: "open" | "closed" | "merged";
  headSha: string;
  headRef: string;
  baseRef: string;
  author: string;
  title: string;
}

export interface MergeOptions {
  expectedHeadSha: string;
  method: "merge" | "squash" | "rebase";
  /**
   * Squash commit title and body, forge-neutral. Used only for `squash`. Each adapter adds its own
   * change request number suffix to the title, e.g. `(#N)` or `(!N)`.
   */
  commit?: { title: string; body: string };
}

export interface MergedChangeRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  mergedAt: string;
  headRef: string;
  /** Commit that landed on the base branch (merge or squash commit), if known. */
  mergeSha: string | null;
}

/** Result of a forge access check: the token works and can read the repo, or why not. */
export type RepoAccess = { status: "ok" } | { status: "bad_token" | "no_repo"; message: string };

export type LabelTarget = { kind: "ticket" | "change_request"; number: number };

export interface MergeResult {
  merged: boolean;
  sha?: string;
  message?: string;
}

/**
 * Deterministic forge operations codeplant performs itself. Agents never get forge
 * credentials; they only see ticket context codeplant passes into the brief.
 */
export interface Forge {
  readonly kind: ForgeKind;
  /** Stable reference used in specs, e.g. "github:owner/repo#12" or "gitlab:group/repo#12". */
  ticketRef(number: number): string;
  findTriggeredTickets(label: string): Promise<TriggeredTicket[]>;
  getTicket(number: number): Promise<Ticket>;
  /** Comments with id > afterId, oldest first. */
  listComments(ticket: number, afterId: number): Promise<Comment[]>;
  postComment(ticket: number, body: string): Promise<number>;
  /** Close the ticket (codeplant does this once the ticket's work has merged). */
  closeTicket(number: number): Promise<void>;
  /** Create an open ticket with these labels and return it (used for the sub-issue of a split part). */
  createTicket(input: { title: string; body: string; labels: string[] }): Promise<Ticket>;
  /**
   * Link `child` to `parent`. GitHub adds `child` as a sub-issue of `parent`; GitLab adds a
   * related-issue link. Neither edits the parent's body.
   */
  linkSubIssue(parent: number, child: number): Promise<void>;
  /** Open tickets (not pull requests) without `label`. Needs the `production_plan` flag. */
  listBacklog(label: string): Promise<BacklogTicket[]>;
  /** Close the ticket as "not planned" (GitHub's state reason; GitLab has none, so a plain close). */
  closeTicketNotPlanned(number: number): Promise<void>;

  openChangeRequest(input: { head: string; base: string; title: string; body: string }): Promise<ChangeRequest>;
  getChangeRequest(number: number): Promise<ChangeRequestInfo>;
  updateChangeRequestBody(number: number, body: string): Promise<void>;
  /** Discussion comments on the change request (not inline review threads), id > afterId, oldest first. */
  listChangeRequestComments(number: number, afterId: number): Promise<Comment[]>;
  postChangeRequestComment(number: number, body: string): Promise<number>;
  /** Merge if the head is still `expectedHeadSha`; never force. */
  mergeChangeRequest(number: number, opts: MergeOptions): Promise<MergeResult>;
  /** Change requests whose commits include `sha` (for defect attribution). */
  changeRequestsForCommit(sha: string): Promise<number[]>;
  listMergedChangeRequests(since: Date): Promise<MergedChangeRequest[]>;

  addLabels(target: LabelTarget, labels: string[]): Promise<void>;
  removeLabel(target: LabelTarget, label: string): Promise<void>;

  /** Check that the token is accepted and can read the repo (used by `codeplant doctor`). */
  checkRepoAccess(): Promise<RepoAccess>;
  /** Whether a label with exactly this name exists in the repo. */
  labelExists(name: string): Promise<boolean>;

  /** Login (GitHub) or username (GitLab) of the user the token belongs to (used by `codeplant setup`). */
  currentUser(): Promise<string>;
  /**
   * Create a repo label (used by `codeplant setup`). `color` is six hex digits without "#".
   * Fails if the label already exists, so call `labelExists` first.
   */
  createLabel(name: string, opts: { color: string; description: string }): Promise<void>;
}

/** Normalised webhook events. `serve` turns these into "look at this job now" wake-ups. */
export type ForgeEvent =
  | { kind: "ticket_labeled"; ticket: number; label: string; actor: string }
  | { kind: "ticket_comment"; ticket: number; comment: Comment }
  | { kind: "change_request_comment"; number: number; comment: Comment }
  | { kind: "change_request_updated"; number: number; headSha: string; actor: string }
  | { kind: "change_request_closed"; number: number; merged: boolean }
  | { kind: "ping" };

export interface WebhookParser {
  readonly kind: ForgeKind;
  /** Constant-time signature/token check. */
  verify(headers: Record<string, string | undefined>, rawBody: string, secret: string): boolean;
  /** Events relevant to codeplant; unknown payloads produce []. */
  parse(headers: Record<string, string | undefined>, rawBody: string): ForgeEvent[];
}
