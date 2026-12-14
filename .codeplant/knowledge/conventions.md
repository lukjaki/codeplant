# Conventions

- **CONV-1** TypeScript, ESM only, `strict` and `noUncheckedIndexedAccess`. Relative imports end in `.js`. No `any`; narrow `unknown` instead.
- **CONV-2** Node built-ins are imported with the `node:` prefix. No new runtime dependency without a clear need; prefer the standard library.
- **CONV-3** The core is forge-neutral: only `src/forge/*` may know GitHub or GitLab shapes. Everything else uses the types in `src/forge/types.ts`.
- **CONV-4** Agent output is never trusted. Every artifact an agent writes is validated with a zod schema from `src/contract/schemas.ts` before use; invalid output is rejected with the validation errors as feedback.
- **CONV-5** Gates are deterministic and fail closed. A missing configuration produces `misconfigured`, never `skipped` or `pass`.
- **CONV-6** Persistence goes through the async `JobStore` interface. Job fields live in the JSON document, so adding a field needs no migration, but every new field gets a default in `newJob()`.
- **CONV-7** Every state change goes through `Ctx.transition` and every notable action through `Ctx.event`, so the event log (and the dashboard) stay complete.
- **CONV-8** Comments codeplant posts on a forge end with the `<!-- codeplant -->` marker (use `renderNotice` or the other renderers in `src/render.ts`).
- **CONV-9** Tests use vitest, live in `test/`, and use real temporary git repositories with `FakeForge` and `ScriptedDriver` from `test/helpers.ts` rather than mocks of git. A test that proves an acceptance criterion has the criterion id in its name, e.g. `it("AC-2 lists jobs as JSON", …)`.
- **CONV-10** User-facing text (CLI output, comments, docs) is plain, short and concrete. Name the thing and what to do next.
