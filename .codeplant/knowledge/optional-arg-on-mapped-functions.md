# Proposal: do not add a parameter to a function that callers pass to `.map`

## Problem

Base tests call `jobs.map(summary)`. Job codeplant-46-c planned `summary(j, clock?)`.
Then `.map` passes the array index as `clock`, and `pnpm typecheck` fails in tests that the change must not edit.

## Proposed convention

1. Keep the signature of a function that callers pass to `.map`, `.filter` or `.forEach`.
2. Add a factory that returns a mapper, for example `summaryAt(clock)`, and call it as `jobs.map(summaryAt(clock))`.
3. Let the old function call the factory with no argument.
