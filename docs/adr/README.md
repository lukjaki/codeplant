# Architecture Decision Records

Each ADR records one settled decision: its context, the decision, consequences, and the alternatives considered. All were accepted on 2026-12-14 during the design grilling session, unless a later ADR says otherwise.

| ADR | Decision |
|---|---|
| [0001](0001-quality-first.md) | Quality is the primary goal, measured against a human baseline |
| [0002](0002-grilling-intake.md) | Underspecified tickets are grilled in ticket comments |
| [0003](0003-structured-spec.md) | Structured spec with ID'd, verifiable acceptance criteria and hash-bound approval |
| [0004](0004-forge-adapters.md) | Full forge adapters for GitHub and GitLab via their APIs |
| [0005](0005-agent-agnostic-drivers.md) | Agent-agnostic drivers plus an artifact-file contract |
| [0006](0006-two-modes.md) | Two modes: local `run` and self-hosted `serve` |
| [0007](0007-default-pipelines.md) | Fixed default pipelines with configurable stations and hook points |
| [0008](0008-own-state-machine.md) | Own state machine over Postgres/SQLite with an event log |
| [0009](0009-deterministic-verify.md) | Verify is deterministic, has no LLM, and fails closed |
| [0010](0010-human-merge-and-queue.md) | Humans enqueue with `/merge`; codeplant runs a bisecting merge queue |
| [0011](0011-repo-knowledge.md) | Repo knowledge lives in `.codeplant/knowledge/` and changes only through human review |
| [0012](0012-isolation-and-scheduling.md) | Container per job; caps, budgets and fair scheduling |
| [0013](0013-split-config.md) | Technical config in the repo, governance on the server |
| [0014](0014-untrusted-input.md) | Layered mechanical defenses; the approved spec is the trust boundary |
| [0015](0015-parallelism.md) | Parallel split change requests and review lenses; best-of-N is opt-in |
| [0016](0016-holdout-tests.md) | Holdout acceptance tests that Implement never sees |
| [0017](0017-factory-floor-dashboard.md) | Event-log-driven isometric factory-floor dashboard |
| [0018](0018-own-core-reuse-edges.md) | Own core, reusing commodity parts at the edges |
| [0019](0019-recipes.md) | Stack-agnostic core with per-repo recipes |
| [0020](0020-apache-2-open-source.md) | Fully open source under Apache-2.0 with a DCO |
| [0021](0021-feature-flags.md) | Large features ship behind a feature flag, not on a feature branch |
| [0022](0022-sub-issues-and-split-gate.md) | Split parts get sub-issues, plan up front and pass one gate |
