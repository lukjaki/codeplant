# ADR-0007: Fixed default pipelines with configurable stations and hook points

**Status:** Accepted

## Context
The quality guarantees depend on invariants, while projects differ in how each station runs.

## Decision
- Default pipelines per work type: `feature` and `bug`.
- Stations are configurable: agent, model, skill, strictness, retries, timeout, budget. Optional stations can be switched off.
- Custom stations can be inserted at defined **hook points**.
- **No user-defined DAGs.** The core enforces the invariants (see design §2).

## Consequences
- Metrics are comparable across projects.
- Customization stays in configuration, with no workflow language to maintain.

## Alternatives considered
One fixed pipeline for everything; fully user-defined DAGs.
