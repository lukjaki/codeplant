# Pilot: codeplant on its own repository

The first real run of the factory. Its purpose is to find integration problems that the tests (which use a fake forge and scripted agents) cannot: the live GitHub API, real Claude Code runs, real prompts.

## Setup

| Piece | Where | Why |
|---|---|---|
| Runner | `~/.codeplant/runner` (a clone of the `pilot` branch, built) | The factory runs from a frozen build, never from code it is changing. Update it deliberately: `git pull && pnpm build`. |
| Factory's clone | `~/.codeplant/repos/codeplant` | Job worktrees are created here, not in your working checkout. |
| Config | `~/.codeplant/config.yml` | Base branch `pilot`, you as the only approver and merger, $3 per station run, $50 a month, one job at a time. |
| Recipe | [`.codeplant/recipe.yml`](../.codeplant/recipe.yml) | Every Verify check declared. Lint and format are `false` because the repo has no linter or formatter yet. The Docker and Postgres tests stay out of Verify. |
| Protected paths | in the recipe | The factory's own gates (`src/verify.ts`, `src/checks.ts`, `src/diff.ts`, `src/engine/**`, `skills/**`, …). A plan that touches them waits for `/approve-plan`. |
| Knowledge | [`.codeplant/knowledge/`](../.codeplant/knowledge/) | Conventions (CONV-n) and pointers to the glossary, design and ADRs. |

A dry run of the full Verify gate on a synthetic change passed every check in about 35 seconds.

## Running a ticket

1. Add the `codeplant` label to the issue (the first one is [#3](https://github.com/lukjaki/codeplant/issues/3)).
2. Step the factory by hand, so you can look at each station's output:

   ```bash
   cd ~/.codeplant/runner && ./dist/cli.js run --once
   ```

3. Answer grilling rounds in the issue, approve the spec with `/approve-spec`, run `run --once` again after each reply.
4. Review the pull request (it targets `pilot`). Comment, then `/fix`, or `/merge`.
5. When you stop stepping by hand, run `./dist/cli.js start`. It gives the factory and the floor in one terminal: it advances jobs and serves the dashboard at http://127.0.0.1:7420. Press Ctrl-C to stop it.

Inspect a job with `./dist/cli.js jobs`, `./dist/cli.js events codeplant-3`, and the archived runs (brief, outputs, agent log) in `~/.codeplant/data/jobs/<job>/runs/`.

## What to record

For each ticket, note in the issue or a pilot log:

- every escalation and whether it was right;
- every output rejection (bad agent output the contract caught) and the prompt change it suggests;
- what Verify and Review caught, and anything they missed that you found in human review;
- cost per station (`agent_run` events) and wall time.

## Known gaps to watch

The empty-match gap is closed. Verify now probes `test_select` with a tag that no test can match. When the probe exits 0, Verify reports `trace.select` as `misconfigured`. [scripts/test-select.mjs](../scripts/test-select.mjs) stays as a second guard.


- The read-only stations are allowed the Write tool so they can write `.codeplant/out/`; any other file they touch is rolled back and the output rejected.
- Merging is a squash into `pilot`. Merge `pilot` into `main` by hand once M0–M4 land.
