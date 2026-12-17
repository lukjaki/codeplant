# Proposal: seed legacy jobs when a flag removal deletes the only path that made them

## Problem

A flag removal deletes the "flag off" code path. A regression test for old stored data can then no longer make that data through the engine. Job codeplant-38-flag shows this. After the removal of `sub_issues`, every split creates sub-issues, so the AC-18 test cannot make part jobs with no sub-issue.

## Proposed convention

1. Run the engine only up to the point that the old path and the new path share (for example, Grill).
2. Seed the rest in the store with `store.updateJob` and `store.createJob`, with the same fields that the old code wrote.
3. Pass a removed field as `undefined` (for example `sub_issue: undefined`). An old JSON document does not have the field, and `newJob()` now sets a default.
4. Write the artifact files that later stations read, for example the parent's `plan.md` in `data/jobs/<id>/`.
5. Keep every assertion of the old test.
