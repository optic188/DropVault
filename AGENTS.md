# DropVault repository instructions

## Read before working

- Read the relevant module in [SPEC.md](SPEC.md) before proposing or changing product behavior. Its Offers and Reservations contract is the current reference for routes, roles, query parameters, and request bodies. Check the actual table before reproducing it or editing a route.
- Consult [ARCHITECTURE.md](ARCHITECTURE.md) for module boundaries and payment ownership. Read the relevant entry in `DECISIONS.md` once it exists if a task touches an architectural trade-off.
- When a product change is agreed, update the matching requirement, API contract, and acceptance case together. Treat proposals and open questions in the specification as decisions to resolve before implementing that behavior.

## Development workflow

- Work one verifiable scenario at a time through RED → GREEN → REFACTOR. Confirm that RED fails for the expected reason. Implement the smallest complete change, then run the relevant checks.
- Use clear service method names that describe business actions. UI code uses a typed HTTP client. Express routes authenticate and validate with Zod, then call a service. PostgreSQL queries live behind the service's data-access boundary.
- Enforce session roles and ownership on the server. Keep inventory and recipient-limit checks in the reservation transaction. Preserve the signed-webhook confirmation boundary and idempotent payment transitions.
- Keep secrets in runtime configuration. Use isolated fixtures and controllable server time for integration tests. Run concurrency checks through the real HTTP entry points and verify persisted outcomes.

## Commands

Run the API bootstrap and verification commands from the repository root. See [API bootstrap](ARCHITECTURE.md#api-bootstrap) for runtime settings. The demo and cross-service commands are planned.

| Command | Purpose |
|---|---|
| `npm ci` | Install the locked workspace dependencies. |
| `npm run dev:api` | Start local PostgreSQL, apply migrations, and run the Express API. |
| `npm run typecheck -w api` and `npm run lint -w api` | Check the API TypeScript and ESLint rules. |
| `npm run test -w api` | Verify fresh schema setup, upgrades, and constraints against isolated PostgreSQL. |
| `npm run start` | Prepare the local database and start the demo stack. |
| `npm run test:integration` | Run integration tests with an isolated stack and database. |
| `npm run test:payments` | Run the payment integration suite on its own. |
| `npm run verify` | Run PF-01 through PF-04 against the already running stack. |
| `/verify-dropvault` | Invoke the [Claude verification skill](.claude/skills/verify-dropvault/SKILL.md) and report pass/fail with stock counts. |

## History and review

- Use Claude Code as the primary development tool for the submission. Preserve the main prompts in order and verbatim in `AI_LOG.md`, or retain the exported sessions. Record any actual agent error and how it was caught for the AI workflow write-up.
- Make coherent commits after the relevant checks pass. Preserve the real commit history without squash. Follow the user's instructions for publishing and pushing.
