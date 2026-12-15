# codeplant server API (v1)

`codeplant serve` exposes a read-mostly JSON API that the dashboard and the CLI use. All paths are under the server origin. In local mode (`codeplant dashboard`), the server binds to `127.0.0.1` with no auth, and every caller is `admin`.

## Auth

- `GET /auth/login`: redirects to the forge's OAuth (GitHub or GitLab, per server config).
- `GET /auth/callback`: completes OAuth and sets an `HttpOnly` session cookie.
- `POST /auth/logout`
- Every `/api/*` call without a valid session returns `401 {"error":"unauthenticated"}`.
- **Visibility:** a user only sees projects whose repos they can read on the forge.
- **Roles** come from server config: `viewer`, `operator` (per project) and `admin`.

## Endpoints

| Method | Path | Role | Response |
|---|---|---|---|
| GET | `/api/me` | any | `{ "login": "alice", "role": "viewer"\|"operator"\|"admin", "operatorOf": ["proj-id"] }` |
| GET | `/api/projects` | viewer | `[{ "id", "repo", "forge": "github"\|"gitlab" }]` |
| GET | `/api/jobs?project=<id>&all=1` | viewer | `JobSummary[]`, active only unless `all=1` |
| GET | `/api/jobs/:id` | viewer | `{ "job": Job, "events": JobEvent[], "runs": RunSummary[] }` |
| GET | `/api/jobs/:id/runs/:run/:file` | viewer | Raw text of an archived run file (`in/brief.md`, `out/plan.md`, `agent.log`, …) |
| GET | `/api/events?after=<seq>&limit=<n>` | viewer | `JobEvent[]` in `seq` order (replay feed). `limit` defaults to 500, maximum 5000 |
| GET | `/api/stream` | viewer | Server-Sent Events, described below |
| GET | `/api/ledger?project=<id>` | viewer | `Ledger` |
| GET | `/api/stations` | viewer | `StationStats[]` |
| POST | `/api/jobs/:id/cancel` | operator | `{ "ok": true }`. Moves the job to `abandoned` |
| POST | `/api/jobs/:id/replay` | operator | Body `{ "from": "plan"\|"implement"\|"verify"\|"review" }`. Re-runs from that station |

There are deliberately no endpoints for approving or merging. Approvals stay on the forge.

## Types

```ts
type JobState =
  | "grilling" | "awaiting_reply" | "awaiting_approval"
  | "reproducing" | "awaiting_repro_confirmation"
  | "planning" | "awaiting_plan_approval" | "awaiting_release"
  | "implementing" | "verifying" | "reviewing" | "shipping"
  | "in_review" | "queued_for_merge"
  | "escalated" | "done" | "merged" | "abandoned" | "declined";

interface JobSummary {
  id: string; project_id: string; ticket_number: number; state: JobState;
  work_type: "feature" | "bug" | null; parent_job_id: string | null;
  repair_attempts: number; cost_usd: number; cr_url: string | null;
  escalation_reason: string | null; created_at: string; updated_at: string;
}
// `Job` is JobSummary plus the remaining fields in src/store/types.ts.

interface JobEvent { seq: number; job_id: string; project_id: string; ts: string; type: string; data: Record<string, unknown>; }

interface RunSummary { run: string; station: string; files: string[]; }   // run = "003-implement"

interface StationStats {
  station: Station; queued: number; active: number;
  avgDurationMs: number; retryRate: number; costUsd: number;
}

interface Ledger {
  project_id: string;
  groups: { group: "human" | "factory"; merged: number; reverted: number; defects: number;
            revertRate: number; defectRate: number }[];
  causes: { cause: string; count: number }[];
  leading: { acceptancePassRate: number | null; avgReviewRounds: number | null };
}
```

## Event stream

`GET /api/stream` sends `text/event-stream`. The first message is `event: hello` with data `{ "lastSeq": number }`. After that, each event is sent as:

```
event: job_event
id: <seq>
data: {"event": JobEvent, "job": JobSummary}
```

`job` is the job's state **after** the event. Clients reconnect with `Last-Event-ID`, and the server replays everything with a higher `seq`. A `event: ping` is sent every 25 seconds.

### Event types

| `type` | `data` |
|---|---|
| `intake` | `{ ticket, triggeredBy }` |
| `state` | `{ from: JobState, to: JobState }` |
| `agent_run` | `{ station, driver, exitCode, timedOut, durationMs, costUsd }` |
| `output_rejected` | `{ station, errors: string[] }` |
| `verify` | `{ result: "pass"\|"fail"\|"misconfigured", checks: {id, result}[] }` |
| `review` | `{ lens, blocking: number, other: number }` |
| `escalated` | `{ reason, details, resume }` |
| `command` / `command_ignored` / `comment_ignored` | `{ comment, author, command?, reason? }` |
| `split` | `{ children: string[] }` |
| `merge_queue` | `{ action: "enqueued"\|"batch_verify"\|"ejected"\|"merged", batch?: number[], culprit?: number }` |
| `attribution` | `{ change_request, status, cause }`. With `status: inconclusive`: `{ status, reason }`, where `reason` says why bisect found no commit |
| `ticket_status` | `{ action: "read"\|"add"\|"remove"\|"close"\|"sync", label?, error }`. A ticket status update failed; the job carried on |
| `error` | `{ state, message }` |

## Stations on the factory floor

The floor shows these machines, in this order: `intake`, `grill`, `reproduce`, `plan`, `implement`, `verify`, `review`, `ship`, `merge_queue`. Each job state maps to a machine or the holding bay:

| JobState | Where the item is |
|---|---|
| grilling | grill (working) |
| awaiting_reply, awaiting_approval | grill → holding bay (waiting on a human) |
| reproducing | reproduce (working) |
| awaiting_repro_confirmation | reproduce → holding bay |
| planning | plan (working) |
| awaiting_plan_approval | plan → holding bay |
| awaiting_release | plan → holding bay (a flag-removal job waiting for `/release`) |
| implementing | implement (working) |
| verifying | verify (working) |
| reviewing | review (working) |
| shipping | ship (working) |
| in_review | ship → holding bay (human change-request review) |
| queued_for_merge | merge_queue |
| escalated | the machine named by the last state before escalation, lit red, plus the holding bay |
| done, merged | exits the floor at the end of the line |
| abandoned, declined | removed (fades out) |

A `state` event whose `to` is earlier in the line than `from` (e.g. verifying → implementing) is a **repair loop** and animates backwards. `split` events fork one item into several, and `merge_queue` `merged` events join them again.
