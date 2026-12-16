# Convention proposal: name a base-test conflict in the plan, and let a human settle it

## Context

In codeplant #17 part 2, setup runs doctor at the end of every run.
The part 1 tests (test/setup-command.test.ts) turn the `setup_command` flag on themselves.
They call `runSetup` with `openForge` and no `secrets`, and they expect exit code 0 and no warning text.
The holdout tests for AC-13 to AC-16 use the same call shape and expect the doctor step.
Verify sets edited base test files back, so a fixture change (`writeOnly: true`) has no effect.
The implement station switched between two rules over four attempts. Each rule failed one check.

## Proposal

1. When the plan station sees that new behaviour changes base tests that turn the flag on, it says so in the plan.
2. The plan asks for a spec decision before implement starts.
3. One possible decision: flag.default-off accepts edits to base tests that only add an option to the fixture.
4. The implement station does not guess a call-shape rule to tell base tests and holdout tests apart.
