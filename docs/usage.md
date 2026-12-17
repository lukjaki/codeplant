# Using codeplant

This page has the technical details for codeplant: the build status, the setup details, the commands, the ticket status labels, the team server and the known limits.
For a short introduction, see the [README](../README.md).

## Status

**M0–M4 implemented.** codeplant is being piloted on its own repository; see [pilot.md](pilot.md). Everything in the [design](design.md) milestones is built and tested against real git repositories, with fake forges and scripted agents:

| Milestone | What works |
|---|---|
| M0 | Local mode on GitHub: label → grilling in comments → `/approve-spec` → Plan → Implement → Verify → repair loop → change request with an evidence table |
| M1 | Full Verify in clean worktrees: AC traceability, base-fails/head-passes, holdout tests from a separate agent, diff hygiene (guardrails, weakened tests, secrets, new dependencies, suspicious changes, size), diff coverage from lcov, all failing closed. Review station with parallel spec/standards/security lenses. Evidence-first change requests, `/fix`, hash binding (any foreign push re-verifies), review-queue cap, budgets. Gate calibration suite of planted defects (`test/calibration.test.ts`) |
| M2 | Bug pipeline: Reproduce (failing test that must fail for the stated reason, or a manual repro confirmed with `/confirm-repro`). Defect attribution by bisecting with the repro test, `/attribute`, automatic revert detection, and the quality ledger (`codeplant ledger`). `codeplant init`, knowledge proposals in a separate commit, Grill decline, `/codeplant` comment trigger |
| M3 | `codeplant serve`: per-project webhooks (GitHub, GitLab), scheduler with global/per-project caps, priority and budget admission, stalled-job watchdog, Docker sandbox per job (no network by default, egress through a proxy), Postgres store. Batching, bisecting merge queue (or label-only mode). Split plans become parallel, dependency-ordered change requests. GitLab adapter, triage labels, encrypted per-project secrets |
| M4 | JSON API and SSE stream ([api.md](api.md)), forge OAuth with viewer/operator/admin roles, the isometric factory-floor dashboard with replay ([dashboard/](../dashboard/)). Claude Code, Codex and ACP drivers, per-station agents, best-of-N |

## Setup details

Requires Node ≥ 22.13, git, the GitHub CLI signed in (or `GITHUB_TOKEN`; `GITLAB_TOKEN` for GitLab), and a coding agent: Claude Code, Codex, or any ACP agent.

Edit `~/.codeplant/config.yml`: repo, local clone path, your login as approver.

`doctor` checks Node, git, the config, `data_dir`, each agent command, each project (forge token, repo, trigger label, local clone, recipe on `<remote>/<base_branch>`) and, with `sandbox: docker`, the docker daemon. It prints one line for each check: `ok`, `warning` (the check did not run, with the reason) or `problem` (with a `fix:` line). The exit code is 1 when any check is a problem. For each Claude Code command and model, `doctor` sends one tiny prompt, which costs a few cents at most. `doctor --offline` skips this prompt and the forge checks. `doctor` never prints secret values.

`init` drafts the repo's recipe and knowledge with an agent; it opens a change request for you to review.

Agents never change `.codeplant/` (recipe and knowledge): humans make these changes, and a ticket whose plan needs them escalates before Implement.

Merge that change request, add the `codeplant` label to an issue (or comment `/codeplant`), then run `start`.

`start` runs the factory and serves the dashboard in one process. It prints the dashboard URL (http://127.0.0.1:7420 by default). Press Ctrl-C to stop it.

Answer the grilling rounds in the issue comments and approve the spec with `/approve-spec`. Review the change request codeplant opens: comment `/fix` after your review comments to send them back through the factory, or `/merge` to enqueue it.

## Production plan

The production plan is behind the `production_plan` flag. Each project can have a production plan: an order of jobs, pins and one daily production window.

- The order sets which job starts its first implement run next. Other runs keep the stage order.
- A pin means "not before". The job does not start its first implement run before the pin.
- Outside the production window, no new implement, repair, verify, review or ship run starts. A run in progress finishes. Grill, plan and reproduce runs and the merge queue are not limited.
- With no window, the window is always open. With no order, no pins and no window, nothing changes.
- New jobs go to the end of a non-empty order.

The window uses the project's `timezone` setting, an IANA name such as `Europe/Warsaw`. Without it, codeplant uses the server's time zone. Change the plan with the plan endpoints in [api.md](api.md).

### Plan view

With `production_plan` on, the dashboard has a **Plan** tab. Select a project to see its plan as a Gantt chart.

- Each ticket has one row. The parts of a split ticket are sub-rows in dependency order.
- The colour of a bar shows the stage: plan, implement, verify, review or waiting for a human.
- Each bar shows an estimate range, for example "est. 1h–3h". With fewer than 3 finished jobs, the estimate is 1 to 3 hours, or 20 to 60 minutes for each plan step.
- Bars pack to the left inside the production window. A pinned bar does not start before its pin.
- When a running job takes longer than its estimate, later bars move right. A bar that moves to a later window is a moved bar and has a mark.
- An operator change to the order, a pin or the window clears the moved marks.
- A band under the chart shows the concurrency slots in use against the project limit and the global limit.

### Edit the plan in the chart

Operators and admins can change the plan in the chart. Each change goes to the server, and then the chart shows the new layout. A viewer gets an error message.

1. To change the order, drag a bar onto another bar. The dragged bar moves before that bar. To move a bar to the end, drop it on "drop here to move to the end".
2. To pin a bar, click the circle before its name. The pin is the bar's current start. Click the filled circle again to clear the pin.
3. To change the production window, drag the start edge or the end edge of a window. The new time uses the project timezone.
4. To open today's window now, click **Start now**.
5. To keep today's window open later, set a time and click **Extend tonight**.

The server refuses an order that puts a split part before a part it depends on. The chart then lists the connected items. Click **Move together** to move them together to the new place, in dependency order.

## Overlap hold

The overlap hold is behind the `overlap_hold` flag, off by default. Turn it on under `flags:` in `~/.codeplant/config.yml`.

- A job waits before its first implement run when its plan changes a file that the plan of a started job also changes. A started job has at least one implement run.
- The job gets the queued reason `file_overlap` and the text `waits for <job id>: both change <file>`. With `factory_activity` off, the job note shows the text.
- The scheduler checks the overlap after the usage limit and before the review queue. A held job keeps its place in priority order. Jobs behind it can still start.
- `scheduling.shared_files` in `.codeplant/recipe.yml` lists glob patterns, as in `protected_paths`, for files that many jobs may change at once. An overlap only in these files does not hold a job. The scheduler reads the recipe from the waiting job's worktree. Agents never change `.codeplant/`, so a human sets `shared_files`.
- `limits.max_overlap_wait_minutes` (project limit, default 120) is the longest wait. The wait counts from the first `held` event of the current hold. After it, the job starts, and its events get one `overlap_override` event that names the other job and the files.
- Before the first implement run, codeplant rebases the job branch onto the current base branch head and sets the job's `base_sha` to that head. The holdout tests and Implement then both start from the current base. A rebase conflict escalates the job, as the rebase before a change request does.

```yaml
# ~/.codeplant/config.yml
flags: [overlap_hold]
projects:
  - id: app
    limits: { max_overlap_wait_minutes: 120 }
```

## Commands

- `start [--port <n>] [--host <host>] [--poll-interval <seconds>]`: run the factory and the dashboard in one process. `--poll-interval` overrides `poll_interval_seconds` for this process only.
- `run`: run the factory without the dashboard.
- `run --once`: advance every job until idle, then exit.
- `dashboard [--port <n>]`: serve the dashboard only, while a separate `run` does the work.
- `serve [--port <n>] [--host <host>]`: run the team server (webhooks, OAuth, API and dashboard).
- `jobs [--all] [--json]` (`codeplant jobs --json` prints the job list as a JSON array for scripts), `events <job>`.
- `ledger [--json]`, `baseline collect --since <date>`, `baseline report`.
- `init`, `secrets set <name>`, `secrets list`, `config example`.
- `clean [--dry-run]`: remove the worktrees, scratch directories and branches of finished jobs, and orphan directories. `--dry-run` prints "would remove" lines and changes nothing.
- `doctor [--offline]`: check the local setup and print the fix for each problem.
- `setup [options]`: ask a few questions and add or update a project in the config.
- `-p/--project <id>` selects the project for `init`, `ledger`, `baseline` and `secrets`. The global `-c/--config <path>` selects the config file for every command.

## codeplant setup

`codeplant setup` asks a few questions and adds a project to the config file, or updates one.

```bash
./dist/cli.js setup
```

Setup does these steps in this order:

1. It asks for the repo, project id, forge, GitLab base URL, local path, base branch, trigger allowlist, approvers, agent driver and agent command. The defaults come from the repo name, the clone's `origin/HEAD`, the forge user of the token and the agent commands on PATH.
2. When the local path does not exist, it offers to clone the repo with `git clone` over HTTPS (`https://github.com/<repo>` or `<gitlab_base_url>/<repo>`). Git uses your own credential helper. Setup never puts the token in the URL.
3. It prints a diff, asks for confirmation, copies the old file to `config.yml.bak` and writes the config.
4. It stores the forge token with `codeplant secrets` when the secret provider can store values (`CODEPLANT_MASTER_KEY` set). The token never goes into the config file. Otherwise setup prints the `codeplant secrets set` command and the other token sources. Setup never creates a master key.
5. It creates the trigger label when the label does not exist. If this fails, setup prints the error and continues.
6. It runs `doctor` (`doctor --offline` with `--offline`). The exit code of setup is the exit code of doctor.

Options:

- `-y, --yes`: do not ask; use the options and the defaults. A value without a default (for example `--repo`) makes setup exit with code 1 and write nothing.
- `--update`: with `--yes`, change a project that exists already. Without it, setup only adds new projects.
- `--offline`: run doctor offline (no live agent prompt, no forge checks).
- `--project-id`, `--forge`, `--gitlab-url`, `--repo`, `--base-branch`, `--path`, `--driver`, `--agent-command`: the answers to the questions.
- `--trigger-allowlist`, `--approvers`: comma-separated logins.
- `--clone`: with `--yes`, clone the repo when the local path does not exist.
- `--clone-url <url>`: clone from this URL instead of the HTTPS URL of the repo.
- `--token-stdin`: read the forge token from stdin, as `codeplant secrets set` does.

Without `--yes`, an option value becomes the default for its question.

## Ticket status

While a job runs, codeplant keeps exactly one status label on its ticket and swaps it as the job moves on:

| Label | Job states |
|---|---|
| `codeplant:grilling` | `grilling`, `awaiting_reply` |
| `codeplant:awaiting-approval` | `awaiting_approval`, `awaiting_repro_confirmation`, `awaiting_plan_approval` |
| `codeplant:in-progress` | `reproducing`, `planning`, `implementing`, `verifying`, `reviewing`, `shipping` |
| `codeplant:in-review` | `in_review`, `queued_for_merge` |
| `codeplant:escalated` | `escalated` |
| `codeplant:done` | `merged`, `done` |

When a job is abandoned or declined, the status label is removed and the ticket stays open. When the job's change request merges, codeplant closes the ticket. For a split plan it waits until every split change request has merged. The `codeplant` trigger label is left alone.

Status updates are best effort. If the forge refuses one (for example, the token cannot edit labels), codeplant records a `ticket_status` event with the error and the job carries on.

## Team server

```bash
./dist/cli.js serve
```

`serve` takes webhooks at `/webhooks/<project>` (GitHub `X-Hub-Signature-256` or GitLab `X-Gitlab-Token`, checked against the project's `webhook_secret`), runs jobs in Docker containers when `sandbox: docker`, uses Postgres when `database_url` is set, and serves the dashboard behind forge OAuth. Store secrets with `CODEPLANT_MASTER_KEY` set:

```bash
echo -n "$TOKEN" | ./dist/cli.js secrets set forge_token -p my-project
```

## Known limits

- Tuning of the agent prompts (`skills/`) from real pilot runs is ongoing.
- In Docker mode the agent CLI must be installed in the job image, and git commands inside the container cannot see the host repository (recipe commands don't need them).
- The `egress` network policy is enforced only when `egress_proxy` points at a filtering proxy on an internal Docker network.
- Station artifacts are archived in `data_dir/jobs/<job>/runs/` instead of being committed, to keep the change request diff clean.
