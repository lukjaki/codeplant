# ADR-0018: Own core, reusing commodity parts at the edges

**Status:** Accepted

## Context
A survey (2026-12) found several OSS factories that already cover orchestration: Archon, addyosmani/factory, LoopFactory, Fabro, metaswarm, OpenAI Symphony and others. None of them combines grilled ID'd specs, a deterministic base/head Verify, a quality ledger measured against human work, and first-class GitLab support.

## Decision
- codeplant keeps **its own core**: state machine, gates, artifact contract, ledger.
- At the edges it reuses: **ACP** for drivers, an existing **container-sandbox library**, and **Spec Kit-compatible** spec export.
- The artifact contract is published as an open spec.
- Ideas adopted from the survey:
  - fail-closed gates
  - review-queue cap
  - hash binding
  - gate calibration suite
  - commit per station
  - stalled-job watchdog
  - holdout tests
  - bisecting merge queue

## Consequences
- codeplant has full control over the quality invariants, with less work on commodity parts.

## Alternatives considered
Building codeplant as a pack on top of Archon (the invariants would conflict with a general-purpose engine that auto-merges and centers on GitHub); building everything from scratch.
