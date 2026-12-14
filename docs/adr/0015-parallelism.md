# ADR-0015: Parallel split change requests and review lenses; best-of-N is opt-in

**Status:** Accepted

## Context
Parallel work can shorten delivery and improve review. Spending N times the model cost needs evidence that it pays off.

## Decision
- Independent split change requests are implemented in parallel, each in its own container and branch. Dependent ones wait.
- Review runs 2–3 lenses in parallel, and codeplant merges and deduplicates their findings.
- Subagents inside a station are the driver's business.
- **Best-of-N** implementation is opt-in per project and off by default.
- All parallel work counts against the scheduling caps and budgets.

## Consequences
- The merge queue's batch verification catches conflicts between change requests developed in parallel.

## Alternatives considered
Everything sequential; best-of-N on by default.
