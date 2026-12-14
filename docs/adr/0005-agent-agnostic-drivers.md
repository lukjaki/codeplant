# ADR-0005: Agent-agnostic drivers plus an artifact-file contract

**Status:** Accepted

## Context
Users already have coding agents (Claude Code, Codex CLI, Gemini CLI, OpenCode, …). codeplant's value lies in stations and gates, not in an agent loop.

## Decision
- codeplant uses **whatever agent the user has**, configured during setup or in server config.
- v1 drivers run agents **headlessly through their CLI**. **ACP** is supported as an additional driver type.
- The interface is the **artifact contract**: inputs in `.codeplant/in/`, outputs in `.codeplant/out/`, with skills inlined into the brief.
- codeplant **validates every output** itself. The contract is published as an open spec.

## Consequences
- No vendor lock-in, and skills work with any agent.
- Drivers are small.
- Quality guarantees don't depend on which agent is used.

## Alternatives considered
A custom agent loop; adopting a hosted agent product; deep integration through each agent's SDK.
