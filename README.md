# DropVault

DropVault is a local store for scheduled, limited in-game drops. Players reserve pooled units or numbered serials, then complete a mock payment. The API confirms purchases only from signed provider webhooks. Players can buy gifts; admins manage offers and stock and inspect orders.

## Local setup

Use Node.js 24 and npm. From the repository root, run:

```sh
npm ci
npm run start
```

By default, the second command builds React, starts PostgreSQL, applies migrations and starts the API and mock provider. Wait for `DropVault ready`.

In a clean Linux ARM64 container with Node.js 24 and an empty npm cache, both commands and the seeded player and admin login checks took 10.3 seconds.

| Service | Default address |
| --- | --- |
| Storefront and Back office | http://127.0.0.1:3000 |
| API and database health | http://127.0.0.1:3000/api/health |
| Mock payment provider | http://127.0.0.1:3001 |
| Mock provider health | http://127.0.0.1:3001/health |

The provider's payment page opens from checkout. Stop the stack with Ctrl+C. For development, `npm run dev` serves Vite on port 5173 with the same API and provider.

## Demo data

The first embedded-database startup seeds three games and 150 offers. Each offer has a pooled card of 50 units and a numbered card with serials 1–10. All three accounts use the public demo password `DropVault-Demo!`.

Prices are in minor units and opening times are shown in UTC. Reservations last seven minutes by default; `DROPVAULT_RESERVATION_TTL_SECONDS` sets a different lifetime.

| Role | Email | Player ID |
| --- | --- | --- |
| Player | `player1@dropvault.test` | `demo-player-1` |
| Player | `player2@dropvault.test` | `demo-player-2` |
| Admin | `admin@dropvault.test` | — |

On a freshly seeded database, sign in as player 1, search for `Ember Keep` and select **Apply filters** to watch two countdowns: **Ember Keep Starter Credits** opens one minute after seeding and **Ember Keep Scout Skin** opens after three minutes. The catalog rereads sale state automatically at each opening; its inventory counts are not continuously streamed. Open an offer's stock cards for live availability via SSE. Refresh the numbered grid to reread individual serial states.

1. Sign in as player 1. Open a `Live` offer, such as **Ember Keep Field Kit**. Enter a pooled quantity or choose serials, then select **Reserve**. On checkout, select **Continue to payment**, choose **Succeed** at the mock provider and wait for confirmation. **My purchases** shows the order and receipt QR.
2. To buy a gift, reserve another selection with recipient player ID `demo-player-2` and complete the mock payment. Sign in as player 2, open **My purchases**, follow the link in **Gift inbox** and select **Claim gift**. The purchase is also in the recipient's history.
3. Sign in as admin to open **Back office**. Create an offer, select an offer to add pooled or numbered stock cards, and inspect stock counts, orders and their webhook history.

## Restart the demo or use an existing database

Embedded PostgreSQL data persists under `.dropvault/` by default; restarting preserves purchases and the original sale windows. To restart the two-opening timeline with embedded PostgreSQL, stop the stack, unset `DATABASE_URL` and start with a new, empty `DROPVAULT_DATA_DIR`. If another stack remains running, also choose unused `DROPVAULT_DB_PORT`, `DROPVAULT_API_PORT` and `DROPVAULT_PROVIDER_PORT`. In dev mode, choose an unused `DROPVAULT_WEB_PORT` too. `npm run start` rebuilds `web/dist`; use a separate checkout or `npm run dev` for a second stack if an existing preview must stay unchanged. Keep additional data directories out of Git.

If the host cannot start another PostgreSQL process, for example because shared memory is exhausted, use a separate empty database on an existing PostgreSQL server. Set `DATABASE_URL` to that database's connection string, `SESSION_SECRET` to a random value of at least 32 characters, and `DROPVAULT_SEED_DEMO=1` before starting the stack. Choose unused API and provider ports if the default stack is still running. Credentials and secrets belong in runtime configuration, not the repository.

Sessions last eight hours. Embedded startup generates a new session secret unless `SESSION_SECRET` is supplied, so restarting without one requires signing in again. The stack generates a shared `WEBHOOK_SECRET` for its API and mock provider; an explicitly supplied value must contain at least 32 characters. When starting those services separately, use the same secret for both. When running behind HTTPS, `NODE_ENV=production` enables secure session cookies.

## Verification and tests

With the stack running, run:

```sh
npm run verify
```

The command first checks the running demo API and mock provider health routes. It then runs only PF-01 through PF-04 over HTTP with one Playwright worker and trace disabled, using isolated instances of the standard API and mock-provider processes, separate test databases and a controlled server clock. The running demo is used for readiness only. The command sets `DROPVAULT_PROOF_RUNTIME=1` for the proof execution; ordinary Playwright tests use their usual fixtures by default. The report prints actual `available / reserved / sold` observations and fails if a proof is missing, skipped or fails. If the stack uses custom `DROPVAULT_API_PORT` or `DROPVAULT_PROVIDER_PORT` values, set the same values for `npm run verify`.

By default, Playwright's database-backed fixtures start an embedded PostgreSQL server. To reuse an existing server, set `DROPVAULT_TEST_DATABASE_URL` to a connection for a role that can connect to `postgres` and create databases. Each database-backed case creates and drops its own `dropvault_test_*` database. This is separate from the application's `DATABASE_URL`; it is useful when the host cannot start another PostgreSQL process.

Other checks, run from the repository root:

```sh
npm run typecheck
npm run typecheck:integration
npm run lint
node --test scripts/verify.test.mjs
npm run test -w api
npm run test:infra
npm run test:integration -- --workers=1 --trace=off
npm run test:payments
```

Install Chromium once with `npx playwright install chromium` before browser tests. The API workspace's `npm run test -w api` starts its own embedded PostgreSQL and does not use `DROPVAULT_TEST_DATABASE_URL`. The Playwright commands and `npm run verify` do use that variable.

## Scope and cuts

The catalog list does not stream live stock, and individual serial states are refreshed on demand; the stock-card page does receive live availability. This keeps the catalog simple while the server checks inventory at reservation time. Optional waiting rooms, a stock-meter component, manual Back office refunds, sales charts, CSV export and player wishlists or notifications were deferred in favour of reservation, payment and proof correctness. Automatic refunds for late payments remain implemented through the mock provider.

A proposed operator addition is a queue of late payments with pending or failed refunds, so staff can investigate unresolved cases; it is not implemented. Real payments or email, cloud deployment, native mobile apps, multi-currency and translated UI are outside this demo's scope. See [SPEC.md](SPEC.md) and [DECISIONS.md](DECISIONS.md) for the contract and decisions.
