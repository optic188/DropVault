# DropVault

DropVault is a limited-drop store for in-game offers. The repository currently contains the application bootstrap. Product flows and acceptance criteria are in [SPEC.md](SPEC.md).

## Local setup

Use Node.js 24 and npm on macOS. Run these commands from the repository root.

```sh
npm ci
npm run start
```

The startup builds React, starts local PostgreSQL, runs the API migrations, and starts both Express services. Open `http://127.0.0.1:3000` after `DropVault ready` appears. Use `npm run dev` for Vite on `http://127.0.0.1:5173` with the same API and mock provider.

| Check | Default URL |
| --- | --- |
| API and database readiness | `http://127.0.0.1:3000/api/health` |
| Mock payment provider readiness | `http://127.0.0.1:3001/health` |

Use Ctrl+C to stop the stack. Local PostgreSQL state persists under `.dropvault/`. The default database port is `55433`. Set `DROPVAULT_API_PORT`, `DROPVAULT_PROVIDER_PORT`, `DROPVAULT_WEB_PORT`, or `DROPVAULT_DB_PORT` to use different ports. `DROPVAULT_DATA_DIR` selects a separate local data directory, and `DATABASE_URL` tells the API to use an existing PostgreSQL instance.

## Development checks

```sh
npm run typecheck
npm run lint
npm run build -w web
npm run test -w api
```

Install Chromium once with `npx playwright install chromium`, then run `npm run test:infra` to check the Playwright stack. `npm run test:integration` runs the HTTP and browser cases as they are added from [SPEC.md](SPEC.md). Filter by case ID with `npm run test:integration -- --grep RES-01` or run the payment cases with `npm run test:payments`. See the [Playwright test conventions](AGENTS.md#playwright-integration-tests) for fixtures and file locations.
