# codeplant artifact contract (draft v0.1)

Status: **draft**. This document is meant to be published as an open, language-neutral spec, so other agents and factories can implement it.

The contract defines how an orchestrator (codeplant) asks a coding agent to do one station's work, and what the agent must hand back. **Files are the interface.** Agent memory, chat transcripts and claims in the agent's own output have no standing.

## 1. Principles

1. **Files are the interface.** Inputs go in a known directory, and outputs come back in another. Nothing else carries meaning.
2. **The orchestrator validates everything.** Outputs are checked against schemas, and code changes are checked by deterministic gates. An agent's report of success is never trusted.
3. **Untrusted content is data.** Anything that came from outside the orchestrator (ticket text, comments, repo files) is marked as data in the brief.
4. **Agents are interchangeable.** Any agent that can run headlessly in a directory, follow a brief and write files can take part.
5. **Stations are restartable.** A run is fully determined by its inputs, so a failed run is re-run from the same inputs rather than resumed from memory.

## 2. Workspace layout

The orchestrator prepares the workspace, a git checkout of the job branch, before each run:

```
<workspace>/
  .codeplant/
    in/
      brief.md            # the task: instructions + inlined skill + references to inputs
      spec.md             # approved spec (stations after Grill)
      plan.md             # approved plan (Implement and later)
      verify-report.json  # previous Verify failure (repair runs)
      review-findings.json# blocking findings to address (repair runs)
      untrusted/          # ticket, comments, attachments; data only
      knowledge/          # snapshot of repo knowledge
    out/                  # empty at start; the agent writes outputs here
    recipe.yml            # read-only for agents
  <repo files…>
```

- `.codeplant/in/` and `recipe.yml` are **read-only** for the agent. Changing them is a guardrail violation.
- The agent writes station outputs **only** to `.codeplant/out/`. The Implement station may also change repo files.
- Untrusted material appears only under `in/untrusted/`, or inline in `brief.md` inside data fences:

```
<untrusted source="ticket#123 body" author="alice">
…content…
</untrusted>
```

## 3. The brief

`brief.md` always has these sections, in this order:

1. `# Station: <name>`, plus the job ID and attempt number
2. `## Role and limits`: what this station may and may not do (read-only, no network beyond the allowlist, no changes to protected paths, …)
3. `## Skill`: the inlined skill text (e.g. `grilling`, `tdd`)
4. `## Writing style`: the shared plain-English skill from `skills/plain-english.md`, added to every brief. It is guidance only: codeplant does not check the style of agent output.
5. `## Inputs`: a list of input files with one-line descriptions
6. `## Required outputs`: each file the agent must write to `out/`, with its schema reference
7. `## Done when`: how completion is judged. Always ends with: *"Your outputs will be validated; claims of success are not accepted as evidence."*

## 4. Run protocol

1. The orchestrator prepares the workspace and the brief, then starts the agent through a **driver**:
   - **CLI driver:** a non-interactive invocation, e.g. `<agent> -p "$(cat .codeplant/in/brief.md)" --cwd <workspace> …`
   - **ACP driver:** a session over the Agent Client Protocol, with the brief as the first prompt.
2. The agent works until it exits or the station budget (wall time, cost, turns) runs out. Running out of budget ends the run with outcome `budget_exhausted`.
3. The agent's exit code and stdout are logged but **carry no meaning** beyond "the process ended".
4. The orchestrator validates `out/`:
   - required files are present
   - each file is valid against its schema
   - IDs referenced in it exist (AC IDs, convention IDs, file paths)
5. Outcome: `valid` → hand to the next gate | `invalid` → retry within the station's limit, then escalate | `budget_exhausted` → escalate.
6. The orchestrator commits the station's outputs (and code, for Implement) to the job branch: **one commit per station run**.

## 5. Outputs per station

All JSON outputs include `"contract": "codeplant/0.1"`. Markdown outputs carry the same as `contract:` in their YAML frontmatter.

### 5.1 Grill → `out/round.md` *or* `out/spec.md`

A Grill run produces exactly one of these.

**`round.md`** (the next grilling round, which the orchestrator posts as a comment):
```yaml
---
contract: codeplant/0.1
round: 2
self_answered:            # facts the agent settled itself, shown for transparency
  - q: "Which ORM is used?"
    a: "Prisma (prisma/schema.prisma)"
questions:
  - id: Q1
    title: "Empty state"
    body: "What should the list show when there are no orders? …"
    recommended: "Show an empty-state message with a 'Create order' button."
---
```

**`spec.md`** (written once the design tree has no open questions):
```yaml
---
contract: codeplant/0.1
ticket: "github:org/repo#123"
work_type: feature | bug
intent: "One-paragraph statement of the goal."
in_scope: [ "…" ]
out_of_scope: [ "…" ]
decisions:
  - id: D1
    question: "…"
    answer: "…"
    rationale: "…"
acceptance_criteria:
  - id: AC-1
    given: "…"
    when: "…"
    then: "…"
    verification: automated-test | regression-test | e2e | manual-check | review-only
    rationale: "…"          # regression-test only: why this change could break the behaviour
repro:                     # bug only
  steps: [ "…" ]
  expected: "…"
  actual: "…"
---
<free-form notes for humans>
```

A spec may use `e2e` only when the recipe declares `commands.e2e`. Otherwise codeplant rejects the spec and asks for `automated-test` or `manual-check`, because Verify could never run the criterion.

### 5.2 Reproduce → `out/repro.json`
```json
{
  "contract": "codeplant/0.1",
  "mode": "automated | manual",
  "ac": "AC-1",
  "test": { "file": "src/orders/__tests__/total.test.ts", "name": "AC-1 total excludes cancelled lines", "expected_failure": "Expected 40, received 55" },
  "manual": { "steps": ["…"], "hypothesis": "…" }
}
```
For `automated`, the orchestrator runs the test on the base commit and checks that it fails with an error matching `expected_failure`.

### 5.3 Plan → `out/plan.md`
```yaml
---
contract: codeplant/0.1
approach: "…"
steps:
  - id: S1
    description: "…"
    files: [ "src/orders/list.tsx", "+src/orders/empty-state.tsx" ]   # "+" marks a new file
    covers: [ "AC-1", "AC-2" ]
    tests: [ "src/orders/__tests__/list.test.tsx" ]
risks: [ "…" ]
assumptions: [ ]           # any entry here triggers a human gate
size: { files: 4, est_lines: 180 }
split:                     # optional: one change request per group
  - acs: [ "AC-1" ]
    size: { files: 3, est_lines: 90 }        # required per group: the size budget applies to each group
  - acs: [ "AC-2" ]
    depends_on: [ 0 ]                        # starts once group 0 has merged
    size: { files: 2, est_lines: 90 }
flag: orders_empty_state   # required when a feature splits: every group merges behind this flag, off by default
---
```

A feature that splits ships behind `flag` (ADR-0021). Each child change request must leave the base branch's own tests passing with the flag off (`flag.default-off` in Verify). When every child has merged, codeplant creates one more job, which waits for an approver's `/release` and then removes the flag. If the recipe has no `feature_flags` section, a plan that splits a feature escalates instead.

### 5.4 Implement → repo changes + `out/implement.json`
```json
{
  "contract": "codeplant/0.1",
  "steps_done": ["S1", "S2"],
  "tests": [ { "ac": "AC-1", "file": "…", "name": "AC-1 …" } ],
  "notes": "Anything the reviewer should know."
}
```
**Test tagging:** every test that proves an AC includes the AC ID in its name or annotation (`AC-1 …`). The recipe's `test.select` command runs tests by tag.

### 5.4a Implement (rebase conflict) → `out/resolve.json`

Sometimes the job branch does not rebase cleanly onto the base branch. Then codeplant runs the implement agent at each stop of the rebase. The brief lists the conflicting files, the job commit that git replays, the base commits that touch those files, the approved spec and any approver hint. The agent changes only the conflicting files and writes:
```json
{
  "contract": "codeplant/0.1",
  "resolved": true,
  "notes": "How the agent combined the two changes, or why it cannot."
}
```
- `resolved`: `true` when the agent kept both changes and removed every conflict marker. `false` when the two changes contradict each other.
- `notes`: a short explanation for the approver.

Codeplant checks the result. No conflicting file may keep a line that starts with `<<<<<<<` or `>>>>>>>`. The agent may not change any other file. Git must report no unmerged paths after staging. Then codeplant runs `git rebase --continue`.

Codeplant aborts the rebase and escalates the job in these cases. The escalation names the conflicting files.
- `resolved` is `false`. The escalation includes the notes.
- `resolve.json` is missing or fails validation. Codeplant does not run the agent again, because the rebase cannot stay open between runs.
- A conflict marker remains, or the agent changed a file outside the conflict list.
- A conflicting file is under `.codeplant/` or in CI config, or it is in `protected_paths` and the job's approved plan does not list it. The agent does not run in this case. A protected file that the plan lists is the job's own work, so the agent resolves it like any other file, and Verify and review check the result.
- The repair budget (`limits.repair_retries`) is used up. The whole rebase counts as one repair attempt.

An approver can comment `/retry` with a hint. Codeplant then runs the resolution again with the hint in the brief.

### 5.5 Verify → `verify-report.json`

Produced by the **orchestrator**, not an agent. It's included here because repair runs consume it.
```json
{
  "contract": "codeplant/0.1",
  "result": "pass | fail | misconfigured",
  "checks": [
    { "id": "basics.test", "result": "fail", "signature": "sha1-of-normalized-failure", "summary": "2 failing", "log_excerpt": "…", "acs": ["AC-2"] }
  ]
}
```

### 5.6 Review → `out/review-findings.json`
```json
{
  "contract": "codeplant/0.1",
  "lens": "spec | standards | security",
  "findings": [
    { "id": "F1", "severity": "blocking | should-fix | nit", "file": "src/orders/list.tsx", "line": 42, "ref": "AC-2 | CONV-7", "summary": "…", "suggestion": "…" }
  ]
}
```

### 5.7 Holdout tests → `out/holdout/`

Written by a separate agent from `spec.md` only. Each test is tagged with an AC ID. The orchestrator stores them **outside** every Implement workspace and injects them only during Verify.

## 6. Recipe (`.codeplant/recipe.yml`)

```yaml
contract: codeplant/0.1
image: node:22
commands:
  install: pnpm install --frozen-lockfile
  build: pnpm build
  typecheck: pnpm tsc --noEmit
  lint: pnpm eslint .
  format_check: pnpm prettier --check .
  test: pnpm vitest run
  test_select: node scripts/test-select.mjs "{tag}"  # {tag} → "AC-1"; must exit non-zero when no test matches
  coverage: pnpm vitest run --coverage --reporter=json
  run: pnpm start                               # optional
  preview: ./scripts/preview.sh                 # optional
  e2e: pnpm playwright test --grep "{tag}"      # optional
coverage_report: coverage/coverage-final.json
protected_paths: [ "prisma/migrations/**", "src/auth/**", ".github/**" ]
feature_flags:                                  # optional; required before a feature can split
  guide: |
    Flags are keys in src/flags.ts, false by default. Check one with isOn("name").
    In tests, call setFlag("name", true). To remove a flag, delete its key and every isOn("name") check.
scheduling:                                     # optional; used with the overlap_hold flag
  shared_files: [ "src/flags.ts", "src/store/types.ts" ]
```
`scheduling.shared_files` lists glob patterns, as in `protected_paths`. Many jobs may change these files at once. With the `overlap_hold` flag on, an overlap only in these files does not hold a job before its first Implement run. A missing key means an empty list. The scheduler reads the recipe from the waiting job's worktree. Agents never change `.codeplant/`, so a human sets `shared_files` in `.codeplant/recipe.yml`.

`test_select` must exit non-zero when no test name contains `{tag}`. Plain `vitest run -t "{tag}"` exits 0 on an empty match, so wrap it. [scripts/test-select.mjs](../scripts/test-select.mjs) is an example of such a wrapper for vitest. Verify probes `test_select` with a tag that no test can match. When the probe exits 0, the check `trace.select` reports `misconfigured`.

If a gate needs a command the recipe doesn't define, that gate reports `misconfigured`. **Gates fail closed.**

## 7. Versioning

- `contract: codeplant/<major>.<minor>`. Minor versions only add optional fields. Major versions may break compatibility.
- Orchestrators reject outputs whose major version they don't support.

## 8. Open questions (for v0.2)

- A standard way for agents to report progress and partial state while running (useful for the live floor). ACP provides some of this.
- Signed outputs (provenance receipts) for audits.
- Export to the Spec Kit spec format.
