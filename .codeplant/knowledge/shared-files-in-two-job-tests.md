# Proposal: two-job tests and the overlap hold

## Problem

The overlap hold is always on now. Many engine tests start two jobs with the same plan (`PLAN` in test/engine.test.ts). Both plans change `src/multiply.mjs`, so the scheduler holds the second job until the first job is terminal.

The removal of `overlap_hold` broke two tests for this reason:
- "ejects a change request that conflicts with another in the same merge batch"
- "holds new implementation work while the review queue is full"

## Proposed convention

1. A test that needs two jobs with the same planned files to run at once commits a recipe with `scheduling.shared_files` for those files.
2. The test does this before it adds the tickets. The scheduler reads the recipe from the waiting job's worktree.
3. Do not set `limits.max_overlap_wait_minutes` to a small value for this purpose. The schema requires a positive number, and the override depends on time between ticks.
