# ADR-0016: Holdout acceptance tests that Implement never sees

**Status:** Accepted

## Context
If the implementer writes all the tests, it can write tests that fit its own code.

## Decision
- A separate agent writes acceptance tests from the **approved spec only**, tagged by AC ID.
- They are stored outside every Implement workspace and run only during Verify.
- Part of v1, landing in M1.

## Consequences
- This gives a stronger signal that an AC is really satisfied.
- Test-writing cost is higher. The ledger should show whether the extra cost pays off.

## Alternatives considered
Implementer-written tests only; deferring holdout tests until after the pilot baseline.
