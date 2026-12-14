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

Design settled (2026-12). Implementation not started; the first milestone is M0. See [docs/design.md](docs/design.md).

## Documentation

- [Design](docs/design.md): the full system design
- [Artifact contract](docs/artifact-contract.md): the open spec for codeplant's interface to agents (draft)
- [Architecture decisions](docs/adr/): one ADR per key decision
- [Glossary](GLOSSARY.md)

## License

Apache-2.0. Contributions require a DCO sign-off (`git commit -s`).
