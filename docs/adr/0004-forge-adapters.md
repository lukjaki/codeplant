# ADR-0004: Full forge adapters for GitHub and GitLab via their APIs

**Status:** Accepted

## Context
Clients use different trackers. The pilot needs GitHub and GitLab, including self-hosted GitLab.

## Decision
- One **full forge adapter** per platform, covering issues, code, change requests, CI, and events (webhooks with polling fallback).
- Built on the platform **APIs**, not MCP.
- The core uses forge-neutral types (`Ticket`, `ChangeRequest`, …).
- Agents get **read-only** context tools. All writes are deterministic operations that codeplant itself performs.
- Self-hosted GitLab is supported from day one: base URL plus a token per instance.
- Credentials: a GitHub App on GitHub; project or group tokens on GitLab.

## Consequences
- Tracker operations (approvals, links, attribution) are reliable and testable.
- More trackers (Jira, Linear) can be added later as additional adapters.

## Alternatives considered
Tracker-only adapters; an MCP-based integration; supporting every tracker at launch.
