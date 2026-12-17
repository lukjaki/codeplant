# Proposal: a test for an "unchanged behaviour" criterion also checks the new behaviour

## Problem

Verify runs the tagged tests of each criterion on the base commit (check `basefail.AC-n`).
If all of them pass there, Verify fails the job.

Some criteria say that old behaviour stays. Examples: "stage still orders jobs within one priority" and "with the flag off, the order is as today".
A test that checks only the old behaviour passes on the base commit too.
Job codeplant-46-b, attempt 1, failed Verify for this reason (AC-8, AC-9, AC-10, AC-17, AC-19).

## Proposed convention

1. Each test for such a criterion also makes one assertion that only the new code satisfies.
2. For a flag-off criterion, run the same setup again with the flag on and expect the new result.
3. For a "limit still applies" criterion, remove the limit and expect the new result.
4. For an "old order stays within a group" criterion, add a job that the old order would start first.
