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
| GET | `/api/status` | any | `Status`. Tells if the server process or the `codeplant run` process needs a restart to run new code. While the `factory_activity` flag is on, it returns `FactoryActivityStatus` instead |
| GET | `/api/processes` | any | `Status`. Only while the `factory_activity` flag is on; otherwise 404. The restart status moves here from `/api/status` |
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
| GET | `/api/projects/:id/plan` | viewer | `{ plan, timezone, window_state }`. Flag `production_plan` |
| GET | `/api/projects/:id/plan/layout` | viewer | `{ bars, windows, window_state, timezone, now, concurrency }`. Each bar has `job_id`, `state`, `stage`, `ticket_number`, `parent_job_id`, `start`, `end_low`, `end_high`, `moved` and `depends_on`. A pinned bar keeps its time, and unpinned bars fill the free time before it. `end_low` to `end_high` is the estimate. `concurrency` has `project_in_use`, `project_limit`, `global_in_use` and `global_limit`. Flag `production_plan` |
| POST | `/api/projects/:id/plan/order` | operator | Body `{ "order": ["<job id>", …] }`. 409 if a job past its first implement run moves. 409 with `{ error, connected }` if a job comes before a job it depends on. `connected` lists the connected items in dependency order. The order does not change. Flag `production_plan` |
| POST | `/api/projects/:id/plan/move` | operator | Body `{ "job_ids": ["<job id>", …], "before": "<job id>" \| null }`. Moves the jobs together, in dependency order, before the `before` job. `null` moves them to the end. 409 if a job past its first implement run moves. Flag `production_plan` |
| POST | `/api/projects/:id/plan/pin` (also `/plan/pins`) | operator | Body `{ "job_id": "…", "at": "<ISO date and time>" \| null }`. `null` clears the pin. 409 for a job past its first implement run. Flag `production_plan` |
| POST | `/api/projects/:id/plan/window` | operator | Body `{ "window": { "start": "HH:MM", "end": "HH:MM" } \| null }`. `null` removes the window. Flag `production_plan` |
| POST | `/api/projects/:id/plan/start-now` | operator | Opens today's window now. It keeps its usual end. Flag `production_plan` |
| POST | `/api/projects/:id/plan/extend` | operator | Body `{ "end": "HH:MM" \| "<ISO date and time>" }`. Sets a later end for today's window, at most 24 hours after it opens. 400 for a refused time. Flag `production_plan` |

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

// version: package.json version; hash: SHA-256 of the .js/.ts files in the code directory (dist/ or src/).
interface Fingerprint { version: string; hash: string; }

interface ProcessStatus {
  restart_needed: boolean;          // true when the code on disk changed after the process started
  start: Fingerprint | null;        // the code the process started with; null when the process does not check
  current: Fingerprint | null;      // the code on disk at the first change found, else equal to start
}

interface Status {
  server: ProcessStatus;                                // this server process (`serve` or `dashboard`)
  run: (ProcessStatus & { updated_at: string }) | null; // from <data_dir>/run-status.json; null when no `run` process wrote it
}

// GET /api/status while the `factory_activity` flag is on. The same shape as `codeplant status --json`.
interface FactoryActivityStatus {
  factory: FactoryStatus;
  projects: ProjectStatus[];      // only the projects that you can see
}

interface FactoryStatus {
  running: boolean;               // true while a heartbeat record is younger than 3 × its poll interval
  last_tick_at: string | null;
  pid: number | null;
  host: string | null;
  poll_interval_seconds: number | null;
}

type QueuedReason = "dependency" | "global_limit" | "project_limit" | "budget" | "review_queue" | "usage_limit" | "file_overlap" | "priority" | "window" | "pin" | "plan_order";
type Activity = "working" | "queued" | "factory_not_running";

interface ProjectStatus {
  project_id: string;
  waiting: (JobSummary & { link: string; commands: string[] })[];
  in_progress: (JobSummary & {
    station: string; since: string; running_seconds: number;
    activity: Activity;
    queued_reason: QueuedReason | null;
    reason: string | null;        // readable text for a queued job, null otherwise
    working_seconds?: number;     // only when activity is "working"
  })[];
  recently_finished: (JobSummary & { finished_at: string })[];
}
```

Each long-running process (`run`, `serve`, `dashboard`) checks its code every 60 seconds. At the first change, it logs one warning. The dashboard shows a banner when `server.restart_needed` or `run.restart_needed` is true. Start the process with `--restart-on-update` to let it restart itself on the new code.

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
| `held` | `{ reason: QueuedReason }`. The scheduler skipped a runnable job. Behind the `factory_activity` flag; see below |
| `overlap_held` | `{ reason: "file_overlap", text, holder, files }`. The scheduler held a job for a file overlap. Behind the `overlap_hold` flag, and only while `factory_activity` is off; see below |
| `overlap_override` | `{ holder, files: string[] }`. A job held for an overlap waited longer than `limits.max_overlap_wait_minutes` and started while the overlap still existed. `holder` is the other job. Behind the `overlap_hold` flag |
| `error` | `{ state, message }` |

### The `held` event

This shape is behind the `factory_activity` flag.

The scheduler sets the job field `queued_reason` on each tick on which it skips a runnable job. It clears the field when the job starts. `reason` is one of these codes. The scheduler checks them in this order, and the first code that blocks the job wins:

| `reason` | Meaning |
|---|---|
| `dependency` | The job waits for its first unmerged dependency to merge |
| `global_limit` | The factory reached `max_concurrent_jobs` |
| `project_limit` | The project reached its own concurrency limit |
| `budget` | The monthly budget is reached |
| `usage_limit` | The job's agent driver is held until its usage limit resets |
| `file_overlap` | Another started job of the same project plans to change the same files. The text is `waits for <job id>: both change <file>`. Only with the `overlap_hold` flag on; see below |
| `review_queue` | The review queue of the project is full |

With the `production_plan` flag on, the production plan adds three codes. The job field `queued_text` has the readable text, and the `held` event has it as `text`:

| `reason` | Text |
|---|---|
| `window` | `outside the production window, starts HH:MM` |
| `pin` | `pinned to start at HH:MM` |
| `plan_order` | `planned after <job id>` |

With `production_plan` on, `GET /api/jobs` also returns `queued_reason` and `reason` (the plan text) for each job.

- A `held` event comes only when `queued_reason` changes to a new non-null value. A job that the scheduler skips for the same reason on many ticks gets one `held` event.
- When the reason clears, the scheduler appends no event.
- For `file_overlap`, the `held` event also has `text`, `holder` (the other job) and `files` (all overlapping files). The text names the first overlapping file in plan order. With `factory_activity` off, the job `note` shows the same text.
- The scheduler no longer writes held reasons into the job `note`. Station briefs do not get scheduler text from `note`.

### Overlap holds

This behaviour is behind the `overlap_hold` flag. It is off by default.

Before a job's first Implement run, the scheduler compares the files in the job's plan with the planned files of the other started jobs of the same project. When the files overlap, the scheduler holds the job:

- The job gets the note `waits for <job id>: both change <file>`.
- With `factory_activity` on, the job gets the queued reason `file_overlap` and one `held` event with `text`, `holder` and `files`.
- With `factory_activity` off, the job gets one `overlap_held` event with the same data.
- A held job keeps its place in priority order. The scheduler skips it and starts the next runnable job.

For a split part, the scheduler uses only the plan steps that cover the part's acceptance criteria.

A human lists the files that many jobs may change at once under `scheduling.shared_files` in `.codeplant/recipe.yml`. The patterns are globs, as in `protected_paths`. The scheduler ignores these files when it compares plans:

```yaml
scheduling:
  shared_files:
    - src/flags.ts
```

A job waits for an overlap for `limits.max_overlap_wait_minutes` at most (server config, per project, default 120). The wait starts at the job's latest `file_overlap` hold event. After the wait, the scheduler starts the job and appends one `overlap_override` event with `holder` and `files`.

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
