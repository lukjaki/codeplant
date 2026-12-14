# ADR-0017: Event-log-driven isometric factory-floor dashboard

**Status:** Accepted

## Context
Operators need to see what's happening. A clear visual also makes the factory easy to understand.

## Decision
- The v1 dashboard (M4) centers on an **isometric factory floor**: stations as machines, jobs as items on conveyors. It is animated **only from the event log over SSE**.
- It also has:
  - drill-down into machines and jobs
  - **replay** of past jobs or whole days
  - plain ledger and jobs views
  - operator-only actions
- **Approvals stay on the forge.**
- Sign-in is through the forge (OAuth), and visibility follows repo access. Roles are viewer, operator and admin, with OIDC later.
- Local mode runs on localhost with no auth.

## Consequences
- The visualization can't diverge from reality, and replay comes almost for free.
- Original, simple flat art. React plus a 2D canvas renderer.

## Alternatives considered
CLI only; a conventional dashboard without the floor; a pure visualization with no drill-down.
