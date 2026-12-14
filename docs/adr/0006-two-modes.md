# ADR-0006: Two modes, local `run` and self-hosted `serve`

**Status:** Accepted

## Context
Asynchronous grilling needs an always-on endpoint for webhooks. Trying codeplant and contributing to it should take as little setup as possible.

## Decision
- One codebase with two modes:
  - `codeplant run`: local, polling, SQLite, git worktrees, the developer's own agent login.
  - `codeplant serve`: self-hosted team server, webhooks, Postgres, container per job, non-interactive credentials per project.
- The team server is the pilot target. No hosted SaaS for now.

## Consequences
- Code and credentials stay on infrastructure the agency or the client controls.
- The two modes need parity tests.

## Alternatives considered
Local-only; server-only; a hosted SaaS.
