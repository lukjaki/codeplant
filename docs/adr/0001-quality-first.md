# ADR-0001: Quality is the primary goal, measured against a human baseline

**Status:** Accepted

## Context
A factory can be optimized for autonomy, speed, cost or quality. codeplant is built for internal use at an agency first, where shipping defects to clients is the costliest failure.

## Decision
- The primary goal is **quality**.
- Outcome metrics: **escaped defects** and **reverts/hotfixes** per change request.
- Leading metrics: **acceptance pass rate** and **review churn**.
- Code-health checks are **gates**, not charted metrics.
- Everything is compared against **human-authored change requests** on the same repos, attributed by the same mechanism. Defects are attributed by bisecting with the reproduction test, an approver confirms with `/attribute`, and each attribution records a **cause class**.
- Baseline collection starts at M0.

## Consequences
- Verification and review get more of the budget than raw autonomy.
- A defect has to be traceable to the change request that introduced it, which requires deep forge integration.
- Cause classes point to the station that needs improving.

## Alternatives considered
Using autonomy rate, cycle time or cost as the primary metric. Rejected: each of these can improve while delivered quality gets worse.
