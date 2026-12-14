import { createHmac, timingSafeEqual } from "node:crypto";
import type { Comment, ForgeEvent, ForgeKind, WebhookParser } from "./types.js";

type Headers = Record<string, string | undefined>;

/** Case-insensitive header lookup. */
export function header(headers: Headers, name: string): string | undefined {
  const want = name.toLowerCase();
  for (const [k, v] of Object.entries(headers)) if (k.toLowerCase() === want) return v;
  return undefined;
}

function safeEqual(a: string, b: string): boolean {
  const ab = Buffer.from(a, "utf8");
  const bb = Buffer.from(b, "utf8");
  if (ab.length !== bb.length) {
    // Still burn a comparison so timing does not depend on where lengths diverge.
    timingSafeEqual(ab, ab);
    return false;
  }
  return timingSafeEqual(ab, bb);
}

function parseJson(rawBody: string): Record<string, any> | null {
  try {
    const v: unknown = JSON.parse(rawBody);
    return v && typeof v === "object" ? (v as Record<string, any>) : null;
  } catch {
    return null;
  }
}

function isNum(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

export class GitHubWebhookParser implements WebhookParser {
  readonly kind = "github" as const;

  verify(headers: Headers, rawBody: string, secret: string): boolean {
    const sig = header(headers, "x-hub-signature-256");
    if (!sig || !secret) return false;
    const expected = "sha256=" + createHmac("sha256", secret).update(rawBody, "utf8").digest("hex");
    return safeEqual(sig.trim().toLowerCase(), expected);
  }

  parse(headers: Headers, rawBody: string): ForgeEvent[] {
    const event = header(headers, "x-github-event");
    const p = parseJson(rawBody);
    if (!event || !p) return [];
    switch (event) {
      case "ping":
        return [{ kind: "ping" }];
      case "issues": {
        if (p.action !== "labeled" || !isNum(p.issue?.number) || typeof p.label?.name !== "string") return [];
        return [{ kind: "ticket_labeled", ticket: p.issue.number, label: p.label.name, actor: p.sender?.login ?? "" }];
      }
      case "issue_comment": {
        if (p.action !== "created" || !isNum(p.issue?.number) || !isNum(p.comment?.id)) return [];
        const comment: Comment = {
          id: p.comment.id,
          author: p.comment.user?.login ?? "",
          body: p.comment.body ?? "",
          createdAt: p.comment.created_at ?? "",
        };
        return p.issue.pull_request
          ? [{ kind: "change_request_comment", number: p.issue.number, comment }]
          : [{ kind: "ticket_comment", ticket: p.issue.number, comment }];
      }
      case "pull_request": {
        const number = p.pull_request?.number ?? p.number;
        if (!isNum(number)) return [];
        if (p.action === "opened" || p.action === "reopened" || p.action === "synchronize") {
          const headSha = p.pull_request?.head?.sha;
          if (typeof headSha !== "string") return [];
          return [{ kind: "change_request_updated", number, headSha, actor: p.sender?.login ?? "" }];
        }
        if (p.action === "closed") {
          return [{ kind: "change_request_closed", number, merged: p.pull_request?.merged === true }];
        }
        return [];
      }
      default:
        return [];
    }
  }
}

export class GitLabWebhookParser implements WebhookParser {
  readonly kind = "gitlab" as const;

  verify(headers: Headers, _rawBody: string, secret: string): boolean {
    const token = header(headers, "x-gitlab-token");
    if (token === undefined || !secret) return false;
    return safeEqual(token, secret);
  }

  parse(headers: Headers, rawBody: string): ForgeEvent[] {
    const event = header(headers, "x-gitlab-event");
    const p = parseJson(rawBody);
    if (!event || !p) return [];
    const actor: string = p.user?.username ?? "";
    const attrs = p.object_attributes ?? {};
    switch (event) {
      case "Issue Hook": {
        const ticket = attrs.iid;
        const change = p.changes?.labels;
        if (!isNum(ticket) || !change) return [];
        const titles = (ls: unknown): string[] =>
          Array.isArray(ls) ? ls.map((l) => l?.title).filter((t): t is string => typeof t === "string") : [];
        const before = new Set(titles(change.previous));
        return titles(change.current)
          .filter((t) => !before.has(t))
          .map((label) => ({ kind: "ticket_labeled" as const, ticket, label, actor }));
      }
      case "Note Hook": {
        if (!isNum(attrs.id) || attrs.system === true) return [];
        const comment: Comment = {
          id: attrs.id,
          author: actor,
          body: attrs.note ?? "",
          createdAt: attrs.created_at ?? "",
        };
        if (attrs.noteable_type === "Issue" && isNum(p.issue?.iid)) {
          return [{ kind: "ticket_comment", ticket: p.issue.iid, comment }];
        }
        if (attrs.noteable_type === "MergeRequest" && isNum(p.merge_request?.iid)) {
          return [{ kind: "change_request_comment", number: p.merge_request.iid, comment }];
        }
        return [];
      }
      case "Merge Request Hook": {
        const number = attrs.iid;
        if (!isNum(number)) return [];
        const action = attrs.action;
        if (action === "open" || action === "reopen" || (action === "update" && attrs.oldrev)) {
          const headSha = attrs.last_commit?.id;
          if (typeof headSha !== "string") return [];
          return [{ kind: "change_request_updated", number, headSha, actor }];
        }
        if (action === "close") return [{ kind: "change_request_closed", number, merged: false }];
        if (action === "merge") return [{ kind: "change_request_closed", number, merged: true }];
        return [];
      }
      default:
        return [];
    }
  }
}

export function webhookParser(kind: ForgeKind): WebhookParser {
  switch (kind) {
    case "github":
      return new GitHubWebhookParser();
    case "gitlab":
      return new GitLabWebhookParser();
  }
}
