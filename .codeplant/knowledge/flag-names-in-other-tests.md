# Proposal: tests must not name another feature's flag

## Problem

test/desktop-flag.test.ts used `job_cleanup` as an example of "some other declared flag".
The removal of `job_cleanup` made `isOn("job_cleanup")` throw "unknown feature flag".
The flag-removal job did not see the test, because the test merged later.
The merge queue then ejected the job with "basics.test: exit code 1".

## Proposed convention

1. A test that needs "any declared flag" declares its own flag set with `createFlags({...})`.
2. A test names a real flag from src/flags.ts only to test that flag's feature.
3. A flag-removal job searches the whole repository for the flag name, not only the files in the plan.
