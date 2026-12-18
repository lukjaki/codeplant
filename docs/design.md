# codeplant design

Status: **settled** (2026-12-14). Decisions are recorded as ADRs in [adr/](adr/). Terms are defined in the [glossary](../GLOSSARY.md).

---

## 1. Purpose

codeplant is an AI software factory. It takes GitHub and GitLab tickets and produces reviewed change requests backed by evidence. It does this by running whichever coding agent the user already has through fixed pipelines of stations and gates.

- **Audience:** built for internal use at an agency first, and fully open source (Apache-2.0) from day one. The business model is services, not licensing.
- **Scope of v1:** small features and bugs on existing codebases, starting from tickets that are usually **underspecified**.
- **Primary goal: quality.** The factory must be trustworthy before it is fast.

### 1.1 How success is measured ([ADR-0001](adr/0001-quality-first.md))

All metrics are measured against a **baseline of human-authored change requests** on the same repos, collected the same way.

| Kind | Metric |
|---|---|
| Outcome (lagging) | Escaped defects per change request; reverts and hotfixes within N days |
| Leading | Acceptance pass rate on first human review; review churn (rounds and requested changes) |
| Gate (not charted) | Code health: lint, types, diff coverage, conventions |

Target: factory change requests are **no worse than human ones** on escaped defects and reverts, with an acceptance pass rate above 80%.

---

## 2. Pipelines

Each work type has a fixed default pipeline. Stations can be configured, but the order and the invariants cannot ([ADR-0007](adr/0007-default-pipelines.md)).

```
feature:  Intake → Grill → Plan → Implement → Verify → Review → Ship
bug:      Intake → Grill → Reproduce → Plan → Implement → Verify → Review → Ship
```

**Invariants enforced by the core:**
1. Nothing is implemented without an approved spec.
2. A bug fix can't start until there is a confirmed reproduction.
3. A change request only opens after Verify and Review pass.
4. Nothing merges without an explicit human `/merge`.
5. Agents never hold forge credentials.

**Configurable per station:** agent/driver, model, skill, strictness profile, retry limit, timeout, budget. Projects can switch off optional stations and add custom stations at **hook points** (e.g. after Verify: a security scan or a compliance check). User-defined DAGs are not supported.

### 2.1 Intake

- **Trigger:** opt-in per ticket, either the label `codeplant` or the comment `/codeplant`, and only from users on the project's **trigger allowlist**.
- **Work type:** taken from a label or the issue template. If neither says, the agent infers it and confirms in the first grilling round.
- **Triage:** checks whether the ticket fits the factory (size, excluded areas, access needed). If it doesn't, codeplant declines on the ticket with reasons, before spending anything on grilling.

### 2.2 Grill ([ADR-0002](adr/0002-grilling-intake.md))

Skill: `grilling`. Station is read-only.

- The agent builds a **design tree** from the ticket, the codebase and repo knowledge. It answers every *fact* itself and only asks humans for *decisions*.
- Rounds are posted as **ticket comments**: numbered questions, each with a recommended answer and phrased so that "yes" accepts it. A reply like "1 yes, 2 b" is enough.
- Only replies from allowlisted users and approvers count. Other comments are ignored and logged.
- Grilling ends when every branch of the tree is decided. The agent then writes the **structured spec** ([ADR-0003](adr/0003-structured-spec.md)):
  - YAML frontmatter that codeplant validates against a schema.
  - Sections: *Intent*, *In scope / Out of scope*, *Decisions* (the settled tree, with rationale), *Acceptance criteria*, and *Repro* (bugs only).
  - Each AC has an ID (`AC-n`), a Given/When/Then statement and a **verification method**: `automated-test` | `regression-test` | `e2e` | `manual-check` | `review-only`. `regression-test` marks behaviour that already works and must keep working: its tests must pass but are exempt from base-fails, it needs a rationale, and a spec cannot consist of regression criteria alone.
- **Approval:** configured approvers comment `/approve-spec`, which binds the approval to the **spec hash**, or `/revise <note>`, which starts another grilling round. Editing the spec after approval invalidates the approval.
- No auto-approval in v1.

### 2.3 Reproduce (bugs only)

Skill: `diagnosing-bugs`.

- **Default path:** the agent writes a failing test tagged with the bug's AC ID. **codeplant itself** runs it on the base commit using the recipe and checks that it fails *for the expected reason*, not because of a compile error or missing import.
- **Fallback:** if the bug can't reasonably be captured in an automated test, the agent writes precise manual reproduction steps plus a hypothesis. These go to humans as a grilling round. An approver confirms with `/confirm-repro`, and the AC becomes `manual-check`.
- If the agent can't reproduce the bug at all, that's a finding in itself and goes back to the reporter. Implementation does not start.

### 2.4 Plan

Station is read-only.

- Output: a schema-validated `plan.md` containing:
  - each AC mapped to steps and to the tests that will prove it
  - files and modules to touch
  - approach, risks and open assumptions
  - a size estimate
- **Automatic checks:** every AC is covered; every path exists or is explicitly new; the size is within the project budget.
- **Human gate only when a trigger fires:** over budget, protected paths (migrations, auth, infra, public API), or unresolved assumptions.
- **Splitting:** oversized work is split into several change requests, each covering a subset of the ACs, with its own size estimate: the size budget applies per change request. Independent parts run in parallel ([ADR-0015](adr/0015-parallelism.md)). A plan that needs `/approve-plan` splits once it is approved.
- **Feature flags instead of feature branches** ([ADR-0021](adr/0021-feature-flags.md)): a feature that splits ships behind one flag, named in the plan. Every child change request merges to the base branch with the flag off; Verify proves that the base branch's own tests still pass with it off. When all children have merged, an approver turns the flag on where they want to try it and comments `/release`. codeplant then opens one last change request that removes the flag. That change keeps every criterion passing except those whose `given` has the flag off: removing the flag removes that behaviour, so their flag-off tests are deleted and Verify does not trace them.
- **Sub-issues and one gate** ([ADR-0022](adr/0022-sub-issues-and-split-gate.md)): each part gets its own sub-issue, linked to the parent. Every part plans at once and posts its plan on its sub-issue. When every part has a valid plan, codeplant posts one summary on the parent, and one `/approve-plan` there approves the set. Parts then start in dependency order. `/replan` or `/abandon` on a sub-issue acts on that part only. `/abandon` on the parent abandons the whole set. A sub-issue closes when its part merges. The parent closes when every part and the flag-removal change have merged.

### 2.5 Implement

Skill: `tdd`.

- For each AC: write a tagged test, see it fail, implement, see it pass, then refactor. Small commits, one per plan step.
- **codeplant checks the result:** every new AC-tagged test must **fail on base and pass on head**. A test that already passes on base fails the gate.
- **Guardrails**, checked on the diff: no deleting or weakening existing tests; no changes to the recipe, `.codeplant/` config or CI config; no protected paths outside the approved plan.
- **Budgets** per station: wall time, model cost, agent turns. Running out escalates the job. A partial change request is never produced.

### 2.6 Verify ([ADR-0009](adr/0009-deterministic-verify.md))

**Deterministic. No agent and no LLM.** codeplant runs it from the recipe in a **clean container**, cheapest checks first:

1. **Basics:** install, build, typecheck, lint, format, full test suite.
2. **Traceability:** every `automated-test` / `regression-test` / `e2e` AC has at least one tagged test, and all of them pass. Base-fails / head-passes is re-confirmed for `automated-test` ACs.
3. **Holdout tests:** acceptance tests written from the approved spec by a separate agent, never shown to Implement ([ADR-0016](adr/0016-holdout-tests.md)).
4. **Diff hygiene:** guardrails re-checked; secret scan; new dependencies outside the allowlist get flagged; size within the plan; suspicious changes force human review (new network calls, new CI steps, obfuscated code).
5. **Diff coverage:** changed lines meet the per-project threshold.
6. **Flag off (`flag.default-off`, flagged changes only):** the change with the base branch's own tests (new test files left out, edited ones set back) passes with the flag off, so merging it changes nothing users see.
7. **Runtime (if the recipe declares it):** start or preview-deploy the app; run e2e tests tagged with AC IDs; take screenshots for `manual-check` ACs.

**Fail closed:** if the recipe lacks something a gate needs, the gate reports `MISCONFIGURED` and blocks. It never skips silently.

**Repair loop:** the structured failure report goes as an input artifact to a fresh Implement run on the same workspace.
- Retry limit per project (default 3).
- **No-progress detection:** the same failure signature twice in a row stops the loop. One exception, once per job: when only holdout tests fail the same way twice, the holdout tests may be wrong rather than the code. The holdout agent rewrites them from the spec, with the earlier tests and their failures as input, and keeps every check the spec supports. It still never sees the implementation. If the rewritten tests fail the same way twice, the job escalates.
- **Unplanned protected files:** when Implement's only guardrail violation is a protected file the approved plan does not list, the job goes back to Plan once with that as guidance, instead of escalating. A plan that touches protected paths always waits for a human's `/approve-plan`. A second time, the job escalates.
- When retries run out, codeplant escalates on the ticket with what was tried and a diagnosis, and offers `/retry <hint>`, `/replan` and `/abandon`.

### 2.7 Review

Skill: `code-review`.

- **Independent:** a fresh run with no memory of Implement. It sees only the approved spec, the plan, the diff, the Verify report and repo knowledge. It can be configured to use a different agent or model.
- **2–3 reviewers in parallel**, each with a different lens (Spec, Standards, Security), possibly on different models. codeplant merges and deduplicates their findings.
- Each finding is schema-validated and has: a severity (`blocking` / `should-fix` / `nit`), a file:line, and an AC ID or convention ID.
- `blocking` findings go back through the repair loop, after which Verify runs again. Other findings are posted on the change request.

### 2.8 Ship and merge ([ADR-0010](adr/0010-human-merge-and-queue.md))

- codeplant opens the change request with an **evidence-first description**:
  - the approved spec and its hash
  - the **AC evidence table** (each AC → tests/screenshots → status)
  - the Verify summary and holdout results
  - remaining review findings
  - preview link, cost and retries used
- Reviewers are assigned by the forge's own rules (CODEOWNERS / approval rules).
- **Human feedback:** review comments followed by `/fix` start a scoped repair run (Implement → Verify → Review). Comments without `/fix` are treated as discussion.
- **Hash binding:** the change request records the hash of the code that passed Verify and Review. Any later push not made by codeplant drops the evidence badge and requires another Verify.
- **Review-queue cap:** when N codeplant change requests are waiting for human review in a project, no new Implement runs start. Grilling can continue.
- **Merge rule:** *codeplant never merges on its own judgment. Every merge needs a human's explicit `/merge`.*
  - `/merge` puts the change request into codeplant's **merge queue**. The queue batches change requests, rebases them together and runs Verify on the combined result. If the batch fails, it **bisects** to find the culprit, ejects it with an explanation, and merges the rest.
  - Projects that forbid bot merges fall back to **label-only** mode: codeplant labels change requests as "safe with current queue" or "conflicts with !N", and a human merges.
- Merging closes the job and opens the **defect-attribution window**.

### 2.9 Defect attribution and the quality ledger ([ADR-0001](adr/0001-quality-first.md))

- **Reverts** are detected automatically: revert commits and change requests titled "Revert …".
- **Bugs:** the Reproduce station's failing test drives a `git bisect` to the **introducing commit**, which maps to a change request. codeplant proposes the attribution on the ticket, and an approver confirms with `/attribute` or rejects it. Bugs fixed by hand can be attributed with the same command.
- Each attribution records a **cause class**, which shows which station needs improving.
- The **same mechanism runs over human-authored change requests**, so the baseline is collected continuously. Collection starts at M0.

---

## 3. Repo knowledge ([ADR-0011](adr/0011-repo-knowledge.md))

Skill: `domain-modeling`. Stored in the repo under `.codeplant/knowledge/`:

| File | Used by |
|---|---|
| `GLOSSARY.md` | Grill (asks sharper questions, spots ambiguous terms) |
| `adr/` | Plan must respect ADRs; Review flags violations |
| `conventions.md` | Rules with IDs (`CONV-n`) that define Review's Standards axis |
| `examples/` | Pointers to golden reference implementations |

- Knowledge changes only as a **byproduct of jobs**: a new term or decision settled in grilling, or a finding reviewers keep repeating. Each change is proposed as a **separate, human-reviewed commit** in the change request. Agents never edit knowledge silently.
- **`codeplant init`** onboards a repo: it drafts the recipe and the knowledge files, importing an existing CLAUDE.md / AGENTS.md, and grills a human to confirm them.

---

## 4. Architecture

### 4.1 Overview

```
                 ┌──────────────────────── codeplant core (TypeScript) ───────────────────────┐
 forge webhooks ─▶  Forge adapters  ─▶  Job state machine  ─▶  Scheduler  ─▶  Station runner  │
 / polling       │  (GitHub, GitLab)    (+ event log)          (caps, budgets)  (drivers)      │
                 │        ▲                    │                                    │          │
                 │        └── comments, CRs ◀──┘     Verify (deterministic) ◀───────┘          │
                 └──────┬───────────────────────────────┬──────────────────────────┬─────────┘
                        ▼                               ▼                          ▼
                  Postgres / SQLite             Artifact store              Workspaces
                  (state, events, ledger)       (files; job branch)         (container / worktree)
                        ▼
                  Read API + SSE ─▶ Dashboard (factory floor) + CLI
```

### 4.2 Modes ([ADR-0006](adr/0006-two-modes.md))

| | `codeplant run` (local) | `codeplant serve` (team server) |
|---|---|---|
| Events | Polling | Webhooks, with polling fallback |
| Database | SQLite | Postgres |
| Workspace | git worktree (Docker opt-in) | Container per job |
| Agent auth | The developer's own agent login | Non-interactive credentials per project |
| Server config | `~/.codeplant/config.yml` | Per project on the server |
| Dashboard | localhost, no auth | Forge OAuth |

### 4.3 Forge adapters ([ADR-0004](adr/0004-forge-adapters.md))

- GitHub and GitLab in v1, using their **APIs** (Octokit, `@gitbeaker`). Self-hosted GitLab is supported from day one: base URL plus a token per instance.
- Each adapter covers issues (read, post round, read replies, labels/status), code (clone/fetch, push branch), change requests (open, review comments, read feedback), CI (status, logs) and events (webhooks with polling fallback).
- The core talks only to forge-neutral types (`Ticket`, `ChangeRequest`, `Comment`, `Pipeline`).
- Agents read ticket context through read-only tools that the adapter exposes. All writes go through deterministic adapter code that codeplant runs, never through an agent.
- GitHub: use a GitHub App. GitLab: project or group access tokens.

### 4.4 Agent drivers and the artifact contract ([ADR-0005](adr/0005-agent-agnostic-drivers.md))

- codeplant uses **whatever agent the user has**, configured during setup. A project's server config lists the available agents and the default per station.
- **v1 contract:** each run is a headless CLI call, with files exchanged under `.codeplant/in/` and `.codeplant/out/`. Skills are shipped as markdown and **inlined into the brief**, so they work with any agent.
- **ACP** (Agent Client Protocol) is supported as a second driver type, for richer integration with the many agents that implement it.
- **codeplant validates every output itself** (schemas, then Verify). An agent's claim of success is never trusted.
- The contract is published as an open spec: [artifact-contract.md](artifact-contract.md).

### 4.5 Recipes ([ADR-0019](adr/0019-recipes.md))

The core is stack-agnostic. Each repo declares `.codeplant/recipe.yml`: image, install, build, typecheck, lint, format, test (+ tagged test selection), coverage, run, preview, e2e. The first 1–2 stacks will be tuned once the pilot repos are chosen.

### 4.6 Orchestration ([ADR-0008](adr/0008-own-state-machine.md))

- codeplant runs its **own state machine** over Postgres or SQLite. Jobs, station runs, gates and events are database rows; a worker loop advances runnable work.
- Stations are **idempotent and restartable from their input artifacts**. After a crash, the station is re-run; agent memory is never replayed.
- **One commit per station** on the job branch, so runs can be audited and resumed.
- The **append-only event log** powers the factory floor, replay, metrics and the ledger.
- A job waiting on a human is just a state such as `awaiting_reply`. It holds no process and no container.

### 4.7 Isolation and scheduling ([ADR-0012](adr/0012-isolation-and-scheduling.md))

- **One container per job** in server mode. The image comes from the recipe, with the agent CLI injected.
- Secrets and **network egress allowlists are applied per station** (e.g. Implement may reach package registries and the model API, and nothing else).
- A `Sandbox` interface allows microVMs later. An existing container-sandbox library is used where it fits.
- **Scheduling:**
  - a global container cap and per-project caps, with fair scheduling across projects
  - jobs waiting on humans are snapshotted (branch plus artifacts) and their container is released; it's recreated when the reply arrives
  - per-repo locks only for shared targets (previews, shared staging DB)
  - repair loops and `/fix` runs go ahead of new intakes
  - **budget-aware admission:** a job that would exceed its project's spend ceiling waits in the queue with the reason shown
  - **passing failures:** when the agent cannot start for a reason other than a wrong credential (for example "Not logged in" while another run refreshes the login), or the network or the forge fails, codeplant does not escalate at once. It runs the same station again after 2, 5 and then 15 minutes, and escalates after the third retry. Each retry appends a `retry_scheduled` event and posts no comment. A rejected key or failed authentication still escalates at once. A new state starts with a fresh count.
  - **usage-limit holds:** when Claude Code stops at its account's usage limit, codeplant does not escalate the job. It holds the job until the reset time plus 2 minutes, or for 15 minutes when the message has no readable reset time. The job stores the hold end time, so the hold survives a restart. While the hold is active, the scheduler starts no station run that uses the same driver, in any project. Each held job gets the note "held: usage limit, resumes at HH:MM" and the queued reason `usage_limit`. A hold is not a station attempt. After a job is held for more than 24 hours in total, a new usage limit escalates it with the agent's last message.
  - **overlap holds** (flag `overlap_hold`, off by default): the scheduler does not start a job's first Implement run while another started job of the same project plans to change the same files. The job keeps its place in priority order, and the scheduler starts the next runnable job. A human lists files that many jobs may change at once under `scheduling.shared_files` in `.codeplant/recipe.yml`. After `limits.max_overlap_wait_minutes` (default 120), the job starts anyway with an `overlap_override` event. The scheduler checks `usage_limit` first, then `file_overlap`, then `review_queue`. See [docs/api.md](api.md#overlap-holds).
- A **stalled-job watchdog** handles jobs stuck past a timeout and orphaned containers.

### 4.8 Configuration ([ADR-0013](adr/0013-split-config.md))

| Where | What | Who changes it |
|---|---|---|
| Repo `.codeplant/` | recipe, knowledge, station preferences (skill, review profile, coverage threshold, protected paths, hook stations) | Normal change requests |
| Server, per project | forge connection, secrets, **approvers**, **trigger allowlist**, available agents and station defaults, **budget ceilings**, retry caps | Admins |

**Precedence:** the repo can *tighten* server settings but never *loosen* them.

### 4.9 Secrets

- Scoped **per project**, held in a built-in encrypted store behind a pluggable `SecretProvider` (Vault and others later).
- Each station only receives the secrets it needs. **Agents never receive forge credentials**: codeplant itself pushes, opens change requests and comments.
- Each project chooses who pays for model usage (the agency's key or the client's).

### 4.10 Untrusted input ([ADR-0014](adr/0014-untrusted-input.md))

Defenses are layered and mostly mechanical:
1. Capability limits per station: read-only stations, no forge credentials, egress allowlists, diff guardrails.
2. **Provenance marking:** untrusted content (ticket text, comments, repo files) is wrapped in delimited data blocks in the brief. Only codeplant's brief, skills and approved artifacts count as instructions.
3. **The approved spec is the trust boundary.** Stations after approval work from the spec, not the raw ticket.
4. Commenter filtering: only allowlisted users' replies and commands are acted on.
5. Output checks in Verify: secret scan, dependency allowlist, flags for suspicious changes.
6. An LLM injection detector is available only as an **optional hook station**, never as a core defense.

### 4.11 Parallelism ([ADR-0015](adr/0015-parallelism.md))

- Parallel **jobs**, within the scheduling caps.
- Within a job:
  - independent split change requests are implemented in parallel, each in its own container and branch
  - review lenses run in parallel
  - subagents are left to the driver
  - **best-of-N** implementation is opt-in per project and off by default
- The merge queue verifies batches together, which catches semantic conflicts between change requests that were developed in parallel.

---

## 5. Interfaces

### 5.1 Commands on the forge

| Command | Where | Who | Effect |
|---|---|---|---|
| `/codeplant` (or label) | ticket | trigger allowlist | Start intake |
| `/approve-spec` | ticket | approver | Approve the spec (bound to its hash) |
| `/revise <note>` | ticket | approver | Start another grilling round |
| `/confirm-repro` | ticket | approver | Accept a manual reproduction |
| `/release` | ticket | approver | Every part of a flagged feature has merged: remove the feature flag (one last change request) |
| `/retry <hint>` · `/replan` · `/revise <note>` · `/abandon` | ticket | approver | Resolve an escalation (`/revise` re-opens the approved spec: Grill revises it and it needs `/approve-spec` again) |
| `/fix` | change request | reviewer | Start a scoped repair from review comments |
| `/merge` | change request | reviewer with merge rights | Enqueue in the merge queue |
| `/attribute <CR>` | bug ticket | approver | Confirm or set defect attribution |

### 5.2 CLI

`codeplant init | run | serve | status | jobs | logs <job> | artifacts <job> | cancel <job> | replay <job> --from <station> | ledger`

### 5.3 Dashboard ([ADR-0017](adr/0017-factory-floor-dashboard.md))

- **Sign-in with the forge (OAuth).** Users only see projects whose repos they can read. Roles are `viewer`, `operator` (cancel, replay) and `admin`. OIDC can be added later.
- **Factory floor:** an isometric view of stations as machines and jobs as items on conveyors, animated **from the event log over SSE**.
  - Repair loops show as items going back up the line.
  - Jobs waiting on humans sit in a holding bay with a callout.
  - Parallel work shows as conveyors splitting and merging.
- **Drill-down:**
  - machine → queue, throughput, average time, retry rate, cost
  - job → artifact timeline, live agent log, gate history, links
- **Replay:** scrub a past job or a whole day.
- Plain **ledger** (charts) and **jobs** views.
- Operator actions only. **Approvals stay on the forge.**
- Tech: React, with a 2D canvas renderer (e.g. PixiJS). Original, simple, flat isometric art.

---

## 6. Technology

- TypeScript on Node. Distributed through npm (`npx codeplant`) and as a Docker image for `serve`.
- Zod for artifact schemas. Octokit / `@gitbeaker` for the forges. Postgres / SQLite.
- License: Apache-2.0 with a DCO ([ADR-0020](adr/0020-apache-2-open-source.md)).

---

## 7. Positioning

Similar OSS projects already handle orchestration: Archon, addyosmani/factory, LoopFactory, Fabro, metaswarm, OpenAI Symphony and others. codeplant keeps **its own core** and reuses commodity parts at the edges (ACP, sandbox libraries, Spec Kit-compatible spec export) ([ADR-0018](adr/0018-own-core-reuse-edges.md)).

What sets it apart is the **quality chain**:
- grilled specs with traceable ACs
- a deterministic, fail-closed Verify with fails-before/passes-after checks and holdout tests
- independent review
- a ledger measured against human work
- first-class GitLab support

---

## 8. Milestones

| Milestone | Scope | Proves |
|---|---|---|
| **M0 Walking skeleton** | `codeplant run`, GitHub adapter (polling), Claude Code driver, SQLite state machine, artifact contract, feature pipeline end to end (Grill → approve → Plan → Implement → Verify basics → open change request), fail-closed gates, commit per station. **Start human-baseline collection** (standalone script). | The core loop works |
| **M1 Quality gates** | Full Verify (traceability, base/head, holdout tests, hygiene, coverage), repair loop with escalation, parallel Review, evidence-first change requests and `/fix`, guardrails, budgets, review-queue cap, hash binding, gate calibration suite | The output is trustworthy |
| **M2 Bugs + measurement** | Reproduce station, bug pipeline, attribution (bisect, `/attribute`, reverts), quality ledger, `codeplant init`, knowledge proposals | Quality can be measured |
| **M3 Team server** | `codeplant serve`, webhooks, Postgres, container per job with egress rules, per-project secrets, GitLab adapter (incl. self-hosted), scheduling, triage, allowlists, watchdog, merge queue, parallel split change requests | The pilot can run |
| **M4 Factory floor** | Dashboard with OAuth, iso floor, drill-down, replay, ledger and jobs views, operator actions; second driver (e.g. Codex CLI) plus the ACP driver | Visibility; driver contract proven |

Then a **3-month pilot** on 2–3 repos, evaluated against §1.1.

**Pilot repo criteria** (repos to be picked later):
- active development with ~30+ eligible tickets over 3 months
- a working test suite and CI
- at least one internal or friendly-client repo
- one GitHub and one GitLab repo
- at most 2 stacks
- codeplant's own repo joins once it's usable

---

## 9. Skills per station

| Station | Skill |
|---|---|
| Grill | `grilling` |
| Reproduce | `diagnosing-bugs` |
| Implement | `tdd` |
| Review | `code-review` |
| Repo knowledge / `init` | `domain-modeling` |

`skills/plain-english.md` is a shared skill. `renderBrief()` adds it to the brief of every station (grill, reproduce, plan, holdout, implement, review and init) as the `## Writing style` section. It holds codeplant's own short rules for plain English, based on ASD-STE100, for the text that people read. It is guidance only: codeplant does not check the style of agent output.
