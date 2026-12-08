# DropVault API instructions

- Read the affected module in [SPEC.md](../SPEC.md) and its [API error contract](../SPEC.md#api-error-handling) before changing an endpoint.
- Organize feature code under `src/` by module. Use `routes.ts` for Express routing and Zod validation, `service.ts` for business rules and transaction boundaries, and `repository.ts` for database access. Name service methods after the business operations they perform.
- Export a feature router and mount it under `/api` from `src/app.ts`. Keep common middleware in `src/middleware/`. Keep `src/server.ts` responsible for runtime configuration, startup, and shutdown so tests can create the Express app separately.
- Use strict TypeScript and validate external input at the HTTP boundary. Enforce roles and ownership on the server. Keep database and provider credentials in runtime configuration.
- Keep PostgreSQL setup, migrations, and transaction helpers in `src/db/`. Add numbered SQL files for changes to an already applied schema. Verify a fresh setup and an upgrade from the previous schema after a migration change.
- Use a failing integration test first for behavior changes. Use isolated PostgreSQL fixtures, control time in expiry tests, and check the committed outcome after concurrent HTTP requests.
