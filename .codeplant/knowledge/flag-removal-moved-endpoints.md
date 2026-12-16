# Proposal: a flag removal checks the dashboard mock and old tests of moved endpoints

## Problem

The `factory_activity` flag moved the restart status from `GET /api/status` to `GET /api/processes`.
With the flag on, the dashboard fell back to `/api/status` when `/api/processes` failed.
The flag removal deleted that fallback.
Two places still used the old path, and the plan did not list them:

1. `dashboard/mock/server.ts` served the restart status at `/api/status`.
2. Older tests in `test/server.test.ts` read the restart status from `/api/status`.

The flag removal also made the new scheduler run in older tests.
`test/cleanup.test.ts` then saw a `held` event for a job with an unmerged dependency.

## Proposed convention

1. When a flag moves an endpoint, the flag-removal plan searches the dashboard mock and all tests for the old path.
2. When a flag changes the scheduler, the flag-removal plan names the older tests that see new events.
