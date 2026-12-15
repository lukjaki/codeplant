# Convention proposal: a follow-up change request keeps the earlier part's test contract

## Context

A feature can ship in several change requests behind one flag.
The tests of the first part turn the flag on themselves.
Verify runs the base branch's tests against the next part (check flag.default-off).
These tests therefore see the new behaviour of the next part.

## Problem

In codeplant #17, part 2 added doctor at the end of `runSetup`.
The part 1 tests expect exit code 0 from runs that a full doctor fails.
The plan said to update these tests, but verify runs the base copy of them.
The holdout tests, written from the spec, expect the doctor step in every run.

## Proposal

1. A plan for a follow-up part names the base tests that the new behaviour changes.
2. The plan keeps these tests green with an option that only the earlier tests use, or it asks for a spec decision.
3. The new behaviour is the default for the option names of the existing runners (`forge`, `secrets`).
