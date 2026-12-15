# Proposal: verify must copy holdout helper files

## Problem

Verify step 6 in src/verify.ts copies only the files in holdout.json `tests[].file`.
The holdout station can also write shared helper modules, for example `test/holdout/desktop-holdout-fakes.ts`.
Verify does not copy these helpers into the head worktree.
The holdout suites then fail on import, and no holdout test runs.
Implement cannot fix this failure, because Implement never sees the holdout files.

Job codeplant-21-a, attempt 1, failed verify for this reason.

## Proposed fix

Choose one:

1. Verify copies the whole job holdout directory into the head worktree.
2. The holdout brief tells the station to put helpers inline in each test file.

Option 1 is safer. It also covers fixtures and data files.
