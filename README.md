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

**M0 (walking skeleton).** Local mode works on GitHub with Claude Code: label → grilling in comments → `/approve-spec` → Plan → Implement → Verify (the recipe's basic checks, failing closed) → repair loop → pull request with an evidence table. See [docs/design.md](docs/design.md) for the full design and milestones.

## Quick start (local mode)

Requires Node ≥ 22.13, git, the GitHub CLI signed in (or `GITHUB_TOKEN`), and Claude Code.

```bash
pnpm install && pnpm build
```

```bash
./dist/cli.js config example > ~/.codeplant/config.yml
```

1. Edit `~/.codeplant/config.yml`: repo, local clone path, your login as approver.
2. In the target repo, commit a `.codeplant/recipe.yml` that declares every basic check (see [the contract](docs/artifact-contract.md#6-recipe-codeplantrecipeyml)). Use `false` for any step the repo doesn't have.
3. Add the `codeplant` label to an issue, then run:

```bash
./dist/cli.js run
```

Answer the grilling rounds in the issue comments, approve the spec with `/approve-spec`, and review the pull request codeplant opens. Use `codeplant jobs` and `codeplant events <job>` to inspect jobs. To start collecting the human baseline:

```bash
./dist/cli.js baseline collect --since 2026-11-01
```

### Known M0 limits

- Trigger by label only; `/codeplant` comments and triage come later.
- Verify runs basic checks only. AC traceability, base-fails/head-passes, holdout tests and coverage arrive in M1.
- No Review station yet (M1). No bug pipeline (M2). No server, containers or GitLab (M3).
- Station artifacts are archived in `data_dir/jobs/<job>/runs/` instead of being committed to the job branch, to keep the pull request diff clean.

## Documentation

- [Design](docs/design.md): the full system design
- [Artifact contract](docs/artifact-contract.md): the open spec for codeplant's interface to agents (draft)
- [Architecture decisions](docs/adr/): one ADR per key decision
- [Glossary](GLOSSARY.md)

## License

Apache-2.0. Contributions require a DCO sign-off (`git commit -s`).
