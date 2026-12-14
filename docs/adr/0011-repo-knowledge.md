# ADR-0011: Repo knowledge lives in `.codeplant/knowledge/` and changes only through human review

**Status:** Accepted

## Context
Grill, Plan and Review are only as good as what they know about each repo's domain and conventions.

## Decision
- Repo knowledge lives in `.codeplant/knowledge/`: `GLOSSARY.md`, `adr/`, `conventions.md` (rules with IDs), and `examples/`. It is maintained with the `domain-modeling` skill.
- Changes are proposed only as a **byproduct of jobs**, in a separate commit that a human reviews.
- `codeplant init` bootstraps the recipe and knowledge, imports an existing CLAUDE.md / AGENTS.md, and grills a human to confirm.

## Consequences
- Knowledge is versioned with the code, readable by any agent, and portable.
- Review findings can cite specific rules (`CONV-n`).

## Alternatives considered
Relying on whatever files already exist; storing knowledge in codeplant's database.
