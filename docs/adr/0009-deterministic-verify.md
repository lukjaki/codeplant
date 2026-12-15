# ADR-0009: Verify is deterministic, has no LLM, and fails closed

**Status:** Accepted

## Context
A gate that can be argued with isn't a gate. Agents are known to game "make the tests pass".

## Decision
Verify is run entirely by codeplant from the recipe, in a clean container, in this order:
1. basics
2. AC traceability and **base-fails/head-passes**
3. holdout tests
4. diff hygiene: guardrails, secret scan, dependency allowlist, suspicious-change flags
5. diff coverage
6. optional runtime/e2e checks with screenshots

Additional rules:
- If a gate's prerequisites are missing, it reports `MISCONFIGURED` and **blocks**.
- Failures enter a bounded **repair loop**: retry limit (default 3), no-progress detection, then escalation offering `/retry`, `/replan` and `/abandon`.
- `test_select` must exit non-zero when no test matches the tag. Before the trace checks, Verify runs it once on head with a tag that no test can contain (`codeplant-no-such-test-<hex>`). When this **empty-match probe** exits 0, Verify reports the check `trace.select` as `misconfigured` and stops. No `trace.AC-n`, `basefail.AC-n` or `holdout.AC-n` check runs, so none can pass on "nothing ran". The probe never runs on base, so a test that cannot load on base still counts as a base failure.
- Every test file that the Implement report (or the repro test) lists must exist on head. Otherwise `trace.AC-n` fails and names each missing file. Base-fails never skips a listed file.
- A **gate calibration suite** (a fixture repo with planted defects) proves in CI that each gate catches its defect.

## Consequences
- Results are reproducible, auditable and the same whichever agent was used.
- Verify can't be stricter than what the repo's tests and tooling support, so recipes need to be good.

## Alternatives considered
Basic checks only; adding an LLM judge inside Verify (judgment belongs to Review).
