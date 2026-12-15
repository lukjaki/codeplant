# codeplant

**A quality-first, open-source AI software factory.**

codeplant turns GitHub and GitLab tickets into reviewed, evidence-backed change requests. It does this by running whichever coding agent you already use through a fixed pipeline of stations and deterministic gates.

```
ticket ─▶ Grill ─▶ (Reproduce) ─▶ Plan ─▶ Implement ─▶ Verify ─▶ Review ─▶ change request ─▶ human /merge ─▶ merge queue
           ▲  human /approve-spec                         │   ▲ repair loop │
           └──────────────── grilling rounds in comments  └───┴─────────────┘
```

Orchestration (webhooks, sandboxes, job boards) is now a commodity. What sets codeplant apart is its **quality chain**:

1. **Grilled specs.** An agent interviews humans in ticket comments until nothing is left assumed. The result is a spec with numbered Given/When/Then acceptance criteria, which a named approver signs off with `/approve-spec`.
2. **Traceable criteria.** Every acceptance criterion maps to a plan step, to tests and to evidence on the change request.
3. **Deterministic Verify.** No LLM is involved. New tests must *fail on the base commit and pass on the head commit*. Diff coverage, guardrails and secret scanning are enforced, and if a gate is misconfigured, Verify fails instead of skipping it.
4. **Independent review.** A separate agent sees only the artifacts and reviews on two axes: does the change match the spec, and does it follow the repo's standards?
5. **A quality ledger.** Every defect and revert is traced back by bisecting to the change request that introduced it. Factory change requests are measured against a baseline of human-written ones.

## Status

**M0–M4 implemented.** codeplant is being piloted on its own repository; see [docs/pilot.md](docs/pilot.md). Everything in the [design](docs/design.md) milestones is built and tested against real git repositories, with fake forges and scripted agents:

| Milestone | What works |
|---|---|
| M0 | Local mode on GitHub: label → grilling in comments → `/approve-spec` → Plan → Implement → Verify → repair loop → pull request with an evidence table |
| M1 | Full Verify in clean worktrees: AC traceability, base-fails/head-passes, holdout tests from a separate agent, diff hygiene (guardrails, weakened tests, secrets, new dependencies, suspicious changes, size), diff coverage from lcov, all failing closed. Review station with parallel spec/standards/security lenses. Evidence-first change requests, `/fix`, hash binding (any foreign push re-verifies), review-queue cap, budgets. Gate calibration suite of planted defects (`test/calibration.test.ts`) |
| M2 | Bug pipeline: Reproduce (failing test that must fail for the stated reason, or a manual repro confirmed with `/confirm-repro`). Defect attribution by bisecting with the repro test, `/attribute`, automatic revert detection, and the quality ledger (`codeplant ledger`). `codeplant init`, knowledge proposals in a separate commit, Grill decline, `/codeplant` comment trigger |
| M3 | `codeplant serve`: per-project webhooks (GitHub, GitLab), scheduler with global/per-project caps, priority and budget admission, stalled-job watchdog, Docker sandbox per job (no network by default, egress through a proxy), Postgres store. Batching, bisecting merge queue (or label-only mode). Split plans become parallel, dependency-ordered change requests. GitLab adapter, triage labels, encrypted per-project secrets |
| M4 | JSON API and SSE stream ([docs/api.md](docs/api.md)), forge OAuth with viewer/operator/admin roles, the isometric factory-floor dashboard with replay ([dashboard/](dashboard/)). Claude Code, Codex and ACP drivers, per-station agents, best-of-N |

## Quick start (local mode)

Requires Node ≥ 22.13, git, the GitHub CLI signed in (or `GITHUB_TOKEN`; `GITLAB_TOKEN` for GitLab), and a coding agent: Claude Code, Codex, or any ACP agent.

```bash
pnpm install && pnpm build
```

```bash
./dist/cli.js config example > ~/.codeplant/config.yml
```

1. Edit `~/.codeplant/config.yml`: repo, local clone path, your login as approver.
   Then check your setup:

```bash
./dist/cli.js doctor
```

   `doctor` checks Node, git, the config, `data_dir`, each agent command, each project (forge token, repo, trigger label, local clone, recipe on `<remote>/<base_branch>`) and, with `sandbox: docker`, the docker daemon. It prints one line for each check: `ok`, `warning` (the check did not run, with the reason) or `problem` (with a `fix:` line). The exit code is 1 when any check is a problem. For each Claude Code command and model, `doctor` sends one tiny prompt, which costs a few cents at most. `doctor --offline` skips this prompt and the forge checks. `doctor` never prints secret values.

2. Draft the repo's recipe and knowledge with an agent; it opens a change request for you to review:

```bash
./dist/cli.js init
```

Agents never change `.codeplant/` (recipe and knowledge): humans make these changes, and a ticket whose plan needs them escalates before Implement.

3. Merge that change request, add the `codeplant` label to an issue (or comment `/codeplant`), then run:

```bash
./dist/cli.js start
```

`start` runs the factory and serves the dashboard in one process. It prints the dashboard URL (http://127.0.0.1:7420 by default). Press Ctrl-C to stop it.

Answer the grilling rounds in the issue comments and approve the spec with `/approve-spec`. Review the pull request codeplant opens: comment `/fix` after your review comments to send them back through the factory, or `/merge` to enqueue it.

Other commands:

- `start [--port <n>] [--host <host>] [--poll-interval <seconds>]`: run the factory and the dashboard in one process. `--poll-interval` overrides `poll_interval_seconds` for this process only.
- `run`: run the factory without the dashboard.
- `run --once`: advance every job until idle, then exit.
- `dashboard [--port <n>]`: serve the dashboard only, while a separate `run` does the work.
- `serve [--port <n>] [--host <host>]`: run the team server (webhooks, OAuth, API and dashboard).
- `jobs [--all] [--json]` (`codeplant jobs --json` prints the job list as a JSON array for scripts), `events <job>`.
- `ledger [--json]`, `baseline collect --since <date>`, `baseline report`.
- `init`, `secrets set <name>`, `secrets list`, `config example`.
- `doctor [--offline]`: check the local setup and print the fix for each problem.
- `-p/--project <id>` selects the project for `init`, `ledger`, `baseline` and `secrets`. The global `-c/--config <path>` selects the config file for every command.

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

### Known limits

- Tuning of the agent prompts (`skills/`) from real pilot runs is ongoing.
- In Docker mode the agent CLI must be installed in the job image, and git commands inside the container cannot see the host repository (recipe commands don't need them).
- The `egress` network policy is enforced only when `egress_proxy` points at a filtering proxy on an internal Docker network.
- Station artifacts are archived in `data_dir/jobs/<job>/runs/` instead of being committed, to keep the change request diff clean.

## Documentation

- [Design](docs/design.md): the full system design
- [Artifact contract](docs/artifact-contract.md): the open spec for codeplant's interface to agents (draft)
- [Server API](docs/api.md): the JSON API and event stream the dashboard uses
- [Architecture decisions](docs/adr/): one ADR per key decision
- [Pilot](docs/pilot.md): how codeplant runs on its own repository
- [Glossary](GLOSSARY.md)

## License

Apache-2.0. Contributions require a DCO sign-off (`git commit -s`).
