# ADR-0010: Humans enqueue with `/merge`; codeplant runs a bisecting merge queue

**Status:** Accepted. Revises the earlier rule "codeplant never merges".

## Context
Humans must stay accountable for every merge. Change requests developed in parallel can conflict semantically even when each passes on its own.

## Decision
- **Rule:** codeplant never merges on its own judgment. Every merge needs a human's explicit `/merge`.
- `/merge` puts the change request into codeplant's **merge queue**. The queue batches change requests, rebases them together, runs Verify on the combined result, **bisects** to find the culprit if the batch fails, ejects it with an explanation, and merges the rest.
- Projects that forbid bot merges use **label-only** mode, and a human clicks merge.
- Supporting rules:
  - change requests are evidence-first
  - `/fix` sends review comments back through the pipeline
  - **hash binding**: a push not made by codeplant after review drops the evidence badge
  - **review-queue cap**: too many change requests awaiting review pauses new Implement runs

## Consequences
- Accountability stays with humans while the merge mechanics are automated.
- The queue reuses the bisection machinery from defect attribution.

## Alternatives considered
Codeplant auto-merging on its own; the forge's native merge queue (no bisection; GitLab merge trains are a paid-tier feature); label-only everywhere.
