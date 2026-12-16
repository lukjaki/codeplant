# Proposal: flag removal and the weakened-tests guardrail

## Problem

A flag-removal job must delete the tests that check the "flag off" behaviour. That behaviour no longer exists after the removal.

`weakenedTests` in src/diff.ts counts each removed `it(` or `expect` line in a test file as a weakened test. The guardrail does not know that the plan approved the deletion. So every flag-removal job that had a "flag off" test fails Verify. A retry of Implement cannot fix this honestly.

Job codeplant-25-flag shows the problem. Plan step S6 deletes the "flag off" test in test/clean.test.ts. Verify then failed on 5 lines in that file and 2 lines in test/sweep.test.ts.

## Proposed convention

1. A flag-removal plan names each "flag off" test that it deletes.
2. Verify does not count the removed lines of a test that the plan names for deletion.
3. Until Verify supports this, a human approves the guardrail failure for a flag-removal job.
4. Implement never keeps a "flag off" test alive by changing its setup so that its old assertions still pass.
