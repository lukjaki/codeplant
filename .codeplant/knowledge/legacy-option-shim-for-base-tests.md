# Convention proposal: edits to base tests do not count in flag.default-off

## Context

Verify runs the base copy of each edited test file against the change (check flag.default-off).
In codeplant #17, a commit added `writeOnly: true` to the fixture in test/setup-command.test.ts.
Verify set that file back, so the edit had no effect and the check failed.

## Proposal

1. Do not keep base tests green by editing them. Verify ignores these edits.
2. Keep the call shape of the base tests working in production code instead (for example, an old option name).
3. Mark this code with a comment that says to delete it when the feature flag is removed.
4. Before you finish, run the base copy of each edited test file against the change:
   `git show <base>:test/x.test.ts > test/zz-base.test.ts`, run it, then delete the copy.
