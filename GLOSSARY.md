# Glossary

Terms used throughout codeplant's code and docs. Use these words and no synonyms.

| Term | Meaning |
|---|---|
| **Acceptance criterion (AC)** | A numbered Given/When/Then statement in a spec (`AC-1`, `AC-2`, …), each with a *verification method*. The unit of traceability. |
| **Agent** | A coding agent the user already has (Claude Code, Codex CLI, Gemini CLI, OpenCode, …). codeplant never implements its own agent loop. |
| **Approver** | A forge user named in server config who may approve specs, confirm reproductions and attribute defects for a project. |
| **Artifact** | A file a station consumes or produces (`spec.md`, `plan.md`, `verify-report.json`, …). Artifacts, not agent memory, are the source of truth. |
| **Artifact contract** | The open spec defining how codeplant hands inputs to an agent and which outputs it expects. See [docs/artifact-contract.md](docs/artifact-contract.md). |
| **Brief** | The task document codeplant writes for an agent run: instructions, the inlined skill, and input artifacts, with untrusted content marked as data. |
| **Cause class** | The category recorded when a defect is attributed: *spec wrong*, *spec missed case*, *plan wrong*, *implementation bug*, *test gap*, *environment*. |
| **Change request (CR)** | Forge-neutral term for a GitHub pull request or GitLab merge request. |
| **Driver** | A small adapter that runs one specific agent headlessly (CLI flags, model, permission mode) or through ACP. |
| **Escalation** | Handing a stuck job back to humans on the ticket, with a diagnosis and commands (`/retry`, `/replan`, `/abandon`). |
| **Estimate** | The low-to-high time range the plan view shows for a job. It comes from the durations of the project's finished jobs and the job's plan step count (flag `production_plan`). |
| **Event log** | The append-only record of every state transition. It drives the factory floor, replay, and the quality ledger. |
| **Evidence table** | The section of a change request's description that maps each AC to the tests or screenshots proving it, with pass status. |
| **Factory floor** | The isometric, live dashboard view of stations and jobs, driven by the event log. |
| **Forge** | A code-hosting platform: GitHub or GitLab (including self-hosted GitLab). |
| **Forge adapter** | The typed integration with one forge, covering issues, code, change requests, CI and events. |
| **Gate** | A point where a job can only proceed if a condition holds: a human command (`/approve-spec`, `/merge`) or a deterministic check (Verify). |
| **Grilling** | The interview process in the Grill station: a design tree is worked in numbered rounds with recommended answers, until nothing is left assumed. |
| **Guardrail** | A diff-based rule that Implement must not break: no deleting or weakening tests, no CI, recipe or config changes, no protected paths outside the plan. |
| **Holdout tests** | Acceptance tests written from the approved spec by a separate agent and never shown to Implement. Verify runs them. |
| **Hook point** | A defined place in a default pipeline where a project can insert a custom station. |
| **Job** | One ticket's journey through the factory. It owns a branch, a workspace and its artifacts. |
| **Knowledge** | Repo-level context in `.codeplant/knowledge/`: glossary, ADRs, conventions with IDs, examples. |
| **Ledger** | The quality ledger: attributed defects, reverts and leading metrics for factory and human change requests. |
| **Merge queue** | codeplant's batching, bisecting queue. A human enqueues with `/merge`; codeplant verifies the combined result and merges. |
| **Moved bar** | A bar in the plan view whose window starts later than its baseline window, the window it had after the last operator change. An operator change clears the mark. |
| **Pipeline** | A fixed, ordered set of stations per work type (`feature`, `bug`). Stations are configurable, but the order and invariants are not. |
| **Production plan** | A project's order of jobs, pins ("not before" times) and one daily production window. The scheduler obeys it (flag `production_plan`). |
| **Production window** | The daily hours in the project's time zone in which new implement, verify, review and ship runs start. |
| **Project** | One repo registered with a codeplant server, with its own secrets, approvers, budgets and agents. |
| **Recipe** | `.codeplant/recipe.yml`, which declares how to install, build, test, lint, typecheck, run and preview the repo, and which image to use. |
| **Repair loop** | The bounded cycle Verify/Review failure → Implement → Verify, with a retry limit and no-progress detection. |
| **Spec** | The approved `spec.md` for a job: intent, scope, decisions, ACs, and a reproduction for bugs. Approval is bound to its hash. |
| **Station** | One stage of a pipeline: Grill, Reproduce, Plan, Implement, Verify, Review, Ship. |
| **Triage** | The intake check that decides whether a ticket fits the factory before any grilling. |
| **Workspace** | The isolated environment a job runs in: a container per job (server mode) or a git worktree (local mode). |
