# ADR-0019: Stack-agnostic core with per-repo recipes

**Status:** Accepted

## Context
Agency clients use different stacks, and Verify must run the *right* commands every time.

## Decision
- The core is stack-agnostic.
- Each repo declares `.codeplant/recipe.yml`: image, install/build/typecheck/lint/format/test, tagged test selection, coverage, run/preview/e2e, protected paths.
- `codeplant init` drafts it and a human confirms.
- The first 1–2 stacks will be tuned once the pilot repos are chosen.

## Consequences
- Verify is deterministic, and onboarding a repo comes down to writing its recipe.

## Alternatives considered
Supporting one hard-coded stack; having agents infer build and test commands per repo.
