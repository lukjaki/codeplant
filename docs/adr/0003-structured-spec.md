# ADR-0003: Structured spec with ID'd, verifiable acceptance criteria and hash-bound approval

**Status:** Accepted

## Context
Verify, Review, the change-request evidence table and defect attribution all need a precise, machine-checkable contract.

## Decision
- `spec.md` has a schema-validated frontmatter with these sections: Intent, In/Out of scope, Decisions (the settled grilling tree), Acceptance criteria and Repro (bugs).
- Each AC has an ID (`AC-n`), a Given/When/Then statement and a verification method: `automated-test | regression-test | e2e | manual-check | review-only`. (`regression-test` was added during the self-hosting pilot: criteria that guard existing behaviour cannot fail on base, so they are exempt from base-fails but need a rationale.)
- **Configured approvers** approve with `/approve-spec`, bound to the **spec hash**, or send it back with `/revise <note>`.
- No auto-approval in v1.

## Consequences
- There is a traceability chain: AC → plan step → test → evidence → defect.
- Any edit after approval requires a new approval.

## Alternatives considered
Free-form prose specs (can't be checked by a machine); executable specs or Gherkin written up front (too heavy for approvers).
