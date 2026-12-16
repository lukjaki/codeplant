<p align="center"><img src="docs/assets/logo.svg" alt="codeplant" width="360"></p>

**A quality-first, open-source AI software factory.**

codeplant turns your GitHub and GitLab tickets into reviewed change requests with evidence. It runs the coding agent you already use through a fixed pipeline of stations and checks. Your team answers questions, approves the spec and merges. codeplant does the rest.

## How it works

```mermaid
flowchart LR
    ticket([ticket]) --> grill[Grill]
    grill -- "grilling rounds in comments" --> grill
    grill -- "human /approve-spec" --> reproduce
    reproduce["Reproduce (bugs only)"] -.-> plan[Plan]
    grill -- "human /approve-spec" --> plan
    plan --> implement[Implement]
    implement --> verify[Verify]
    verify --> review[Review]
    verify -- "repair loop" --> implement
    review -- "repair loop" --> implement
    review --> cr[change request]
    cr -- "human /merge" --> queue([merge queue])
```

You add a label to a ticket. An agent asks questions in the comments until the spec is clear, and a human approves it. Then each station does one job, and the change request reaches you only after it passes Verify and Review.

## Why codeplant

Many tools can run an agent on a ticket. codeplant focuses on the quality of the result:

1. **Grilled specs.** An agent asks humans questions in the ticket comments until nothing is assumed. A named approver signs off the spec with `/approve-spec`.
2. **Traceable criteria.** Each acceptance criterion links to a plan step, to tests and to evidence on the change request.
3. **Deterministic Verify.** No LLM takes part in Verify. New tests must fail on the base commit and pass on the head commit, and a gate that is not configured fails instead of skipping.
4. **Independent review.** A separate agent sees only the artifacts. It checks that the change matches the spec and follows the repository's standards.
5. **A quality ledger.** codeplant traces each defect and revert back to the change request that caused it. It compares factory change requests with human-written ones.

## Quick start

You need Node 22.13 or later, git, a GitHub or GitLab token and a coding agent. See [docs/usage.md](docs/usage.md) for the details of each step.

1. Install and build codeplant:

   ```bash
   pnpm install && pnpm build
   ```

2. Write the example config, then edit it to add your repository, clone path and approver:

   ```bash
   ./dist/cli.js config example > ~/.codeplant/config.yml
   ```

   Or let `codeplant setup` ask a few questions and write the project to the config for you. It shows a diff before each write. `--yes` uses the options and the defaults and asks nothing; `--update` changes a project that exists already. Run `./dist/cli.js setup --help` for every option, and see [docs/usage.md](docs/usage.md#codeplant-setup).

   ```bash
   ./dist/cli.js setup
   ```

3. Check your setup:

   ```bash
   ./dist/cli.js doctor
   ```

4. Let an agent draft the recipe and knowledge for your repository as a change request. Review and merge it:

   ```bash
   ./dist/cli.js init
   ```

5. Start the factory and the dashboard, then add the `codeplant` label to a ticket:

   ```bash
   ./dist/cli.js start
   ```

## Documentation

- [Usage](docs/usage.md): status, commands, ticket status labels, team server and known limits
- [Design](docs/design.md): the full system design
- [Artifact contract](docs/artifact-contract.md): the open spec for codeplant's interface to agents (draft)
- [Server API](docs/api.md): the JSON API and event stream the dashboard uses
- [Architecture decisions](docs/adr/): one ADR per key decision
- [Pilot](docs/pilot.md): how codeplant runs on its own repository
- [Glossary](GLOSSARY.md)

## License

Apache-2.0. Contributions require a DCO sign-off (`git commit -s`).
