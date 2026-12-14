# ADR-0014: Layered mechanical defenses; the approved spec is the trust boundary

**Status:** Accepted

## Context
Ticket text, comments, repo content and tool output can all carry prompt injection.

## Decision
Defenses are layered and mostly mechanical:
- per-station capability limits
- **provenance marking** of untrusted content as data
- **the approved spec as the trust boundary**: stations after approval never take instructions from the raw ticket
- commenter filtering
- output checks in Verify

An LLM injection detector is only an optional hook station.

## Consequences
- The defenses hold even when the model is fooled.
- Running codeplant on public repos becomes viable.

## Alternatives considered
Relying on the agent's built-in safety; making an LLM detector the core defense.
