# ADR-0013: Technical config in the repo, governance on the server

**Status:** Accepted

## Context
If governance settings lived in the repo, anyone able to merge a change request, or a prompt-injected change, could grant themselves approval rights or remove spending limits.

## Decision
- **In the repo** (`.codeplant/`): recipe, knowledge, station preferences, protected paths, hook stations.
- **On the server**, per project: forge connection, secrets, approvers, trigger allowlist, agents and station defaults, budget ceilings, retry caps.
- The repo can **tighten** server settings but never **loosen** them.
- In local mode, the server half lives in `~/.codeplant/config.yml`.
- GitOps for the server half is possible later.

## Consequences
- Governance is out of reach of jobs, while technical settings are versioned with the code.

## Alternatives considered
Everything in the repo; everything on the server.
