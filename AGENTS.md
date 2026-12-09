# DropVault repository instructions

## Read before working

- Read [CLAUDE.md](CLAUDE.md) for development conventions and the [API](api/AGENTS.md), [mock provider](mock-payment/AGENTS.md), or [web](web/AGENTS.md) instructions for the workspace you change.
- Read the relevant module in [SPEC.md](SPEC.md) before proposing or changing product behavior. Its Offers and Reservations contract is the current reference for routes, roles, query parameters, and request bodies. Check the actual table before reproducing it or editing a route.
- Consult [ARCHITECTURE.md](ARCHITECTURE.md) for module boundaries and payment ownership. Read the relevant entry in `DECISIONS.md` once it exists if a task touches an architectural trade-off.
- When a product change is agreed, update the matching requirement, API contract, and acceptance case together. Treat proposals and open questions in the specification as decisions to resolve before implementing that behavior.

## Development workflow

- Work one verifiable scenario at a time through RED → GREEN → REFACTOR. Confirm that RED fails for the expected reason. Implement the smallest complete change, then run the relevant checks.
- Use clear service method names that describe business actions. UI code uses a typed HTTP client. Express routes authenticate and validate with Zod, then call a service. PostgreSQL queries live behind the service's data-access boundary.
- Enforce session roles and ownership on the server. Keep inventory and recipient-limit checks in the reservation transaction. Preserve the signed-webhook confirmation boundary and idempotent payment transitions.
- Keep secrets in runtime configuration. Use isolated fixtures and controllable server time for integration tests. Run concurrency checks through the real HTTP entry points and verify persisted outcomes.

## Commands

Run commands from the repository root. See [API bootstrap](ARCHITECTURE.md#api-bootstrap) for runtime settings and [README.md](README.md#local-setup) for the application stack.

| Command | Purpose |
|---|---|
| `npm ci` | Install the locked workspace dependencies. |
| `npx playwright install chromium` | Install the Chromium binary for browser tests. |
| `npm run dev:api` | Start local PostgreSQL, apply migrations, and run the Express API. |
| `npm run typecheck -w api` and `npm run lint -w api` | Check the API TypeScript and ESLint rules. |
| `npm run test -w api` | Verify fresh schema setup, upgrades, and constraints against isolated PostgreSQL. |
| `npm run start` | Build React and start the API, local PostgreSQL, and mock provider. |
| `npm run dev` | Start the stack and serve the frontend through Vite. |
| `npm run typecheck` and `npm run lint` | Check all application workspaces. |
| `npm run test:infra` | Check the Playwright harness, PostgreSQL, API, mock provider, and browser startup. |
| `npm run test:integration` | Run integration tests with an isolated stack and database. |
| `npm run test:payments` | Run the integration cases tagged `@payments`. |
| `npm run typecheck:integration` | Type-check the Playwright configuration, fixtures, and tests. |
| `npm run verify` | Check the running API and mock, then run only PF-01 through PF-04 over HTTP with isolated test data. |
| `/verify-dropvault` | Invoke the [Claude verification skill](.claude/skills/verify-dropvault/SKILL.md) and report pass/fail with stock counts. |

## Playwright integration tests

- Place HTTP cases in `tests/integration/` and import `test` and `expect` from `tests/fixtures.ts`. Place live browser cases in `web/tests/live/` and use its `fixtures.ts` so the app and `/api` share the Vite origin. Use `*.spec.ts` and include the case ID from [SPEC.md](SPEC.md) in the title.
- Seed the rows each scenario needs in the migrated `database` fixture. Use separate Playwright request or browser contexts for different actors. The `providerURL` fixture starts the mock payment process on demand.
- Use `serverClock.now` as the injected time source for time-dependent services and `serverClock.set(...)` to reach deadline boundaries. The test clock is scoped to the case.

## History and review

- Use Claude Code as the primary development tool for the submission. Preserve the main prompts in order and verbatim in `AI_LOG.md`, or retain the exported sessions. Record any actual agent error and how it was caught for the AI workflow write-up.
- Make coherent commits after the relevant checks pass. Preserve the real commit history without squash. Follow the user's instructions for publishing and pushing.
