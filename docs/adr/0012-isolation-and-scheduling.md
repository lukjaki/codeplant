# ADR-0012: Container per job; caps, budgets and fair scheduling

**Status:** Accepted

## Context
Agents run code they wrote themselves against client repos, and several clients share one server.

## Decision
- **Server mode:** one container per job, lasting across its stations. Secrets and **egress allowlists** are applied per station.
- **Local mode:** git worktrees, with Docker as an opt-in.
- A `Sandbox` interface allows microVMs later.
- **Scheduling:**
  - a global cap plus per-project caps, with fair scheduling
  - jobs waiting on humans are snapshotted and their container is released
  - per-repo locks only for shared targets
  - repair loops and `/fix` runs take priority
  - **budget-aware admission**
- A **stalled-job watchdog** handles stuck jobs and orphaned containers.
- Secrets are scoped per project and held in a built-in encrypted store behind a pluggable provider. **Agents never hold forge credentials.**

## Consequences
- Clients' work is isolated from each other and capacity is used efficiently.
- Model spend per client stays predictable.

## Alternatives considered
Running jobs directly on the host; a container per station; microVMs now; a single shared token set.
