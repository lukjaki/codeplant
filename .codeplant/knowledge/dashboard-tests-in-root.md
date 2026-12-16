# Convention proposal: dashboard logic tests in the root test folder

- Verify runs only `test/**/*.test.ts`. Put the AC tests for dashboard logic there.
- Keep the logic in pure modules in `dashboard/src` (for example `ops.ts`). These modules must not use DOM types or browser globals, because the root `tsconfig.json` has no DOM lib.
- Import them with `.ts` paths, for example `../dashboard/src/ops.ts`. The root `tsconfig.json` sets `rewriteRelativeImportExtensions` for this.
- Test stylesheet rules by reading `dashboard/src/styles.css` as text. `test/dashboard-nightshift-css.test.ts` has a small parser and a WCAG contrast check.
