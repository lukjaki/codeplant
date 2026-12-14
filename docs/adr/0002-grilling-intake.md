# ADR-0002: Underspecified tickets are grilled in ticket comments

**Status:** Accepted

## Context
Real tickets are usually underspecified. Without explicit acceptance criteria, quality can't be verified or measured.

## Decision
- A **Grill** station uses the `grilling` skill. It builds a design tree, answers *facts* itself from the codebase and ticket, and asks humans only for *decisions*, in numbered rounds with recommended answers.
- Rounds are posted as **ticket comments**: one round per comment. We considered putting the conversation in a codeplant-owned block of the ticket description and chose comments.
- Only replies from allowlisted users and approvers count.
- Jobs waiting for replies hold no container.

## Consequences
- An audit trail sits next to the work, and the flow is asynchronous.
- The same flow works when a client's PM is the one answering.

## Alternatives considered
Live chat only; Slack threads; a block in the ticket description; auto-proceeding without approval; rejecting tickets that aren't "ready".
