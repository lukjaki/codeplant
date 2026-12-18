# Proposal: find base tests that break when a flag adds output

## Problem

The removal of `ticket_priority` broke base tests that the plan did not list.
test/status.test.ts compares exact status lines, and the flag-on lines add the priority text.
test/server.test.ts passes a fake project without `limits`, and the flag-on code reads `limits`.

## Proposed convention

1. A flag-removal plan runs the full suite with the flag forced on before it lists the files to change.
2. The plan lists every base test that fails in that run.
3. Implement changes those tests to the flag-on shape. Implement does not hide the new fields.
