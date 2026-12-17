# ADR-0021: Large features ship behind a feature flag, not on a feature branch

**Status:** Accepted

## Context
Plan splits a large feature into several change requests (ADR-0015), each small enough to review. Without anything else, the base branch holds a half-built feature after the first one merges, and users may see it. The usual alternative, a long-lived feature branch, collects merge conflicts and hides integration problems until the end.

## Decision
- A **feature** whose plan splits into two or more change requests ships behind **one feature flag**. Plan names it (`flag`), and the approver sees it with the plan. Bugs and features that fit one change request ship without a flag.
- The repo's recipe says how flags work there (`feature_flags.guide`): how to declare one (off by default), check it, turn it on in a test, and remove it. codeplant does not ship a flag library. If the recipe has no guide, a plan that splits a feature escalates.
- Each child change request merges to the base branch with the flag off. Verify adds `flag.default-off`: it runs the base branch's own tests against the change (new test files left out, edited ones set back). They know nothing of the flag, so they run with it off and must pass. Tests for the new behaviour turn the flag on themselves, so the normal suite and CI also pass. An exception: an edited test file whose base version already names the flag comes from an earlier change request of the same feature. It turns the flag on itself, so it keeps the change's version, because a later change request may change the flagged behaviour that it tests.
- The size budget applies to each split group, not to the whole plan, because splitting is the remedy for size.
- When every child has merged, codeplant creates one more job in `awaiting_release`. An approver turns the flag on wherever they want to try it, then comments `/release`. The job plans, implements and verifies the removal of the flag and the code for it being off, like any other change. Every criterion must keep passing; base-fails does not apply. Deleting the tests of the flag's "off" behaviour, whole test files included, is part of the job, so Implement and Verify allow it, and Verify flags the deleted tests for the reviewer (`hygiene.removed_tests`) instead of failing the guardrails. The ticket closes when that change merges.

## Consequences
- The base branch stays releasable at every merge, and each change request is reviewed on its own.
- Flags do not pile up: each flagged feature ends with a change request that removes its flag. `/abandon` on the waiting job keeps the flag on purpose.
- `flag.default-off` costs one more run of the test suite per flagged change request.
- It proves only what the base branch's tests cover. Behaviour that no test covers can still leak with the flag off; Review is the backstop.
- Each part of a split works on its own sub-issue, and the parent ticket keeps the flag and `/release` ([ADR-0022](0022-sub-issues-and-split-gate.md)).

## Alternatives considered
- Feature branches that merge once at the end: big-bang review and late conflicts.
- Running the tests with the flag forced off through an environment variable: it needs a flag mechanism codeplant can control, and it fails for tests that turn the flag on themselves.
- Keeping the flag after release: flags turn into permanent configuration nobody owns.
