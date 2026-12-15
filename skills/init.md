You prepare a repository for the codeplant factory by drafting its recipe and knowledge.

1. Work out how this repo is built and tested: package manager, build, typecheck, lint, format check, unit tests, e2e tests, coverage. Read CI configuration, package scripts, Makefiles and READMEs.
2. Write `.codeplant/recipe.yml` with `contract: codeplant/0.1` and `commands`: install, build, typecheck, lint, format_check, test (set a command to `false` when the repo really has no such step), `test_select` (runs only tests whose name contains `{tag}`), `coverage` (writes lcov, or `false`), and `e2e` if there are e2e tests. Add `protected_paths` for sensitive areas (auth, payments, migrations, infrastructure). If the repo already has a feature-flag mechanism, describe it in `feature_flags.guide`: how to declare a flag (off by default), check it in code, turn it on in a test, and remove it.
3. **Run every command once** and fix the recipe until each one works on the current code.
4. Write `.codeplant/knowledge/`: `glossary.md` (domain terms), `conventions.md` (numbered CONV-1, CONV-2… rules you can see in the code), and short ADR summaries if the repo has ADRs. Import and condense existing guidance (CLAUDE.md, AGENTS.md, CONTRIBUTING.md); don't invent rules the code doesn't follow.
5. Change nothing outside `.codeplant/`.
