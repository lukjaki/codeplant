/** Forge-neutral types. The core never sees GitHub- or GitLab-specific shapes (ADR-0004). */

export interface Ticket {
  number: number;
  title: string;
  body: string;
  author: string;
  url: string;
}

export interface TriggeredTicket {
  number: number;
  /** Login of whoever applied the trigger label, if known. */
  triggeredBy: string | null;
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

export interface MergedChangeRequest {
  number: number;
  title: string;
  body: string;
  author: string;
  mergedAt: string;
  headRef: string;
}

export interface Forge {
  /** Stable reference used in specs, e.g. "github:owner/repo#12". */
  ticketRef(number: number): string;
  findTriggeredTickets(label: string): Promise<TriggeredTicket[]>;
  getTicket(number: number): Promise<Ticket>;
  /** Comments with id > afterId, oldest first. */
  listComments(number: number, afterId: number): Promise<Comment[]>;
  postComment(number: number, body: string): Promise<number>;
  openChangeRequest(input: { head: string; base: string; title: string; body: string }): Promise<ChangeRequest>;
  listMergedChangeRequests(since: Date): Promise<MergedChangeRequest[]>;
}
