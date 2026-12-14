# ADR-0008: Own state machine over Postgres/SQLite with an event log

**Status:** Accepted

## Context
Jobs may wait days for humans and must survive restarts. The pipeline is small and fixed.

## Decision
- codeplant runs its own state machine: jobs, station runs, gates and events are database rows (Postgres for `serve`, SQLite for `run`).
- Artifacts are stored as files.
- Stations are **idempotent and restartable from their input artifacts**.
- **One commit per station** on the job branch.
- An **append-only event log** feeds the dashboard, replay and the quality ledger.

## Consequences
- Clients don't need to self-host a workflow engine.
- Waiting on a human is just a state, so it costs nothing.

## Alternatives considered
Temporal, Restate, Inngest and similar engines; a queue only; using git as the database.
