# ADR-0022: Split parts get sub-issues, plan up front and pass one gate

**Status:** Accepted (behind the `sub_issues` flag)

## Context
Plan splits a large change into several part jobs (ADR-0015, ADR-0021). Before this decision, every part shared the parent ticket. Plans, escalations, status labels and commands of all parts mixed on one ticket. A human could not see or steer one part on its own. Each part also planned only when it started, so the approver never saw the whole set before work began.

## Decision
- **Sub-issues.** When a plan splits, codeplant creates one ticket for each part and links it to the parent as a sub-issue. The sub-issue lists the part's criteria and carries the trigger label. Intake does not start a job for a sub-issue that a part job owns. On GitLab, codeplant adds a related-issue link instead (ADR-0004).
- **Each part talks on its sub-issue.** A part posts its plan, escalations and status label on its sub-issue, and reads its commands there. The parent keeps its own labels.
- **Up-front planning.** Every part plans at once, also a part that depends on another part. No part implements before the set is approved. The Plan brief of each part lists the whole split: every group's criteria, the group order and the flag.
- **One parent gate.** When every part has a valid plan, codeplant posts one summary on the parent. It shows the size, files, order and sub-issue of each part, and the plan triggers. One `/approve-plan` on the parent approves every part. A part that escalates in planning escalates on its sub-issue, and the parent gets a notice that names it.
- **Replans.** `/replan` on a sub-issue at the parent gate plans that part again and posts a new summary, which becomes the gate. After set approval, `/replan` on a part stops at a gate on its sub-issue, and `/approve-plan` there starts only that part.
- **`/abandon`.** `/abandon` on a sub-issue abandons only that part. codeplant closes its sub-issue as not planned and posts a notice on the parent that names the part. `/abandon` on the parent abandons the parent and every open part, and closes their sub-issues as not planned. A part that runs a station is abandoned when the run ends.
- **Closing.** A part's sub-issue closes when its change request merges. The parent closes when every sibling has merged. For a flagged feature the flag-removal job is a sibling, so the parent stays open until that change merges. The parent still owns the flag and `/release` (ADR-0021).
- Part jobs stored with no sub-issue keep the old behaviour: they use the parent ticket for everything.

## Consequences
- Humans see and steer each part on its own ticket, and approve the whole set once.
- Every part plans before any part implements, so a part that depends on another part plans against the old base. codeplant moves its worktree onto the latest base when its dependencies merge.
- A split creates more tickets on the forge.

## Alternatives considered
- Keep every part on the parent ticket: the comments of all parts mix, and one command cannot address one part.
- A gate for each part: the approver sees the set only piece by piece, and approves many times.
