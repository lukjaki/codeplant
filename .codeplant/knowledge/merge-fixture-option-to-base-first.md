# Convention proposal: put a base-test fixture option on the base branch before the follow-up change

## Context

In codeplant #17 part 2, a human chose the `writeOnly` option to keep the part 1 tests green.
The human added `writeOnly: true` to the fixture in test/setup-command.test.ts on the job branch.
Verify sets edited base test files back to the base branch copy (check flag.default-off).
The fixture line therefore had no effect, and attempts 4 to 7 failed verify.

## Proposal

1. When a human settles a base-test conflict with a fixture option, merge that option to the base branch first.
2. The option must do nothing when it is absent, so the base branch stays green.
3. After the merge, run verify again on the follow-up change.
4. The implement station does not retry the job until this merge is done. A retry cannot change the result.
