# DropVault architecture

## Workspaces and local startup

| Workspace | Responsibility |
| --- | --- |
| [`web/`](web/AGENTS.md) | React, Vite, the typed API client, and browser tests. |
| [`api/`](api/AGENTS.md) | Express API, feature modules, PostgreSQL access and migrations, and API tests. Entry point `api/src/server.ts`. |
| [`mock-payment/`](mock-payment/AGENTS.md) | Separate Express service for the fake checkout and webhook delivery. Entry point `mock-payment/src/server.ts`. |

The root startup supervises both Express processes. The API owns the lifecycle of embedded PostgreSQL and applies migrations before listening. `npm run start` builds React and lets the API serve it. `npm run dev` also starts Vite, which proxies `/api` to the API process. See the [local setup](README.md#local-setup) for commands and port overrides.

## API bootstrap

The API uses Node.js 24, strict TypeScript 5.9, Express 5, Zod 4, and PostgreSQL via `pg`. Node runs the TypeScript entry point directly. ESLint checks the API workspace and `node:test` runs its PostgreSQL tests.

Run `npm ci` and `npm run dev:api` from the repository root to start the API and local PostgreSQL. The local database uses the Git-ignored `.dropvault/` directory. Override it with `DROPVAULT_DATA_DIR`. The API listens on port `3000` and PostgreSQL on `55433` by default. Override them with `PORT` and `DROPVAULT_DB_PORT`. Use `npm run start -w api` with `DATABASE_URL` to connect the API to an existing PostgreSQL server.

The API applies the numbered [SQL migrations](api/migrations) before listening. `schema_changes` records applied files and a transaction-scoped PostgreSQL advisory lock serializes concurrent migration runs. Check API and database readiness at `GET /api/health`.

In demo mode the same transaction applies [demo data migrations](api/migrations/demo) after the schema migrations. Their journal entries include the `demo/` prefix. Embedded PostgreSQL enables demo mode by default. See [Demo data](README.md#demo-data) for the accounts and external database setting.

## PostgreSQL schema

| Area | Tables and relationships |
| --- | --- |
| Accounts | `users` holds player and admin identities and credential hashes. A reservation links to its buyer and can link to a gift recipient. |
| Catalog | `games` → `offers` → `stocks`. `stock_serials` records the numbers for each numbered card. The offer stores its sale window. |
| Reservations | `reservations` → `reservation_items`. Each item belongs to a stock card and stores the unit price at reservation. A pooled item stores a quantity. `reservation_item_serials` links a numbered item to the exact numbers on its card. |
| Payments | `checkouts` belong to a reservation and its buyer. `checkout_idempotency_keys` maps keys scoped to the buyer to a checkout. `payment_webhook_events` and `payment_refunds` reference the checkout's provider payment ID. |
| Purchases | `orders` allow one purchase per reservation and reference its matching checkout. `receipts` and `gift_claims` each allow one row per order. The order's owner is the gift recipient when present and the buyer otherwise. |

The partial unique index on numbered selections allows one unreleased claim per card and serial. The reservation transaction must release expired claims before reserving those serials again. A confirmed sale keeps its claim. Pooled availability and per-offer quota use the linked reservations and deadlines under a transaction. The reservation service checks that every card in the Offer details flow belongs to the same offer.

## Main modules

- **Payments.** Checkout, payment webhooks, refunds, and integration with the mock payment provider.
- **Offers and stock cards.** Catalog, game and offer relationships, sale schedules, and inventory configuration for stock cards.
- **Reservations.** Inventory holds, expiry, and enforcement of per-player purchase limits when reserving.
- **Users.** Login, player and admin roles, one-time gift links, and purchase history.

Each module's design will be discussed separately.

## Payment boundaries

- **Payments module.** Owns payment attempts, signature verification, webhook history, event ordering, deduplication, and refund status. It coordinates confirmation through the reservation and order interfaces.
- **Reservations and orders.** Own reservation deadlines, inventory, purchase limits, and confirmed orders. An eligible payment moves the reservation into a confirmed purchase atomically with the recorded webhook outcome.
- **Mock payment provider.** Runs as a separate local service and serves the fake payment page. It supports succeed, fail, and slow scenarios, sends signed webhooks over HTTP, and can replay or reorder deliveries. It reaches DropVault only through the payment API. The browser redirect reads the result from DropVault.

A valid success confirms an active reservation. A failed event leaves the reservation eligible for a later success within its original window. Late success triggers a full refund through the mock provider. Repeated deliveries reuse the same refund result for that payment.

## Payment tests

Run the integration cases tagged `@payments` with `npm run test:payments`. Playwright exercises the API over HTTP and starts the mock provider in a separate process. Each case that uses the API gets a fresh migrated database on its worker's PostgreSQL server. Inject the test clock into time-dependent services when exercising expiry and webhook timing.

| Test | Expected result |
| --- | --- |
| PAY-01 | Browser return leaves the payment pending. The signed success confirms the order once. |
| PAY-02 | Signed failure records the failed attempt. Units are available again by the reservation deadline. |
| PAY-03 | A delayed webhook is processed even after the browser closes. |
| PAY-04 | Success before the deadline confirms the order. At the deadline and afterward, the late-payment policy applies. |
| PAY-05 | With an active reservation, `failed` followed by a valid `succeeded` before the deadline confirms one order and transfers stock from reserved to sold once. Replay and delivery order come from the mock provider. |
| PAY-06 | Player B buys the final unit after player A's reservation expires. A late `succeeded` for A and its replay produce exactly one full refund. B's sale remains confirmed and available stock stays at zero. |
| PF-03 | Three deliveries of the same `succeeded`, followed by `failed`, leave one confirmed order and the correct stock. This proof also runs in `npm run verify`. |
| SEC-01 | Missing signatures and tampered bodies are rejected with payment, order, reservation, and stock state intact. |

## Offers and stock cards

A game can have multiple offers. An Offer is a named series of stock cards and owns `dropOpensAt` and `dropEndsAt`. A drop is the scheduled sale of an offer. A Stock has an `offerId` pointing to its parent Offer and uses its sale window, with inventory tracked per card.

The admin sets category, unit price, and per-player limit on the Offer. The limit covers purchases and active reservations across all of the offer's stock cards.

The player catalog shows a flat list of offers with the game name on each entry. Catalog filters apply to the offers. Opening an offer displays its stock cards. The player requests serial availability by card ID and submits one or more selected cards as items in a single reservation.

The offer page subscribes to a player-authenticated SSE stream keyed by offer ID. The API sends a current snapshot on connection and publishes absolute available counts after reservation and expiry commits. A periodic expiry loop in the API persists releases even while users wait without making requests. Serial states are still read through the per-card endpoint.

### Catalog categories

- `currency pack` — a pack of in-game currency.
- `skin` — a cosmetic skin.
- `bundle` — a set of items.
- `battle pass` — a battle pass.

### Catalog drop states

- **Upcoming** shows a countdown based on the server timestamp from the catalog response. At the opening time the catalog reads the state again from the API.
- **Live** shows an open drop and its remaining stock.
- **Sold out** shows an open drop with no available units.
- **Ended** shows that the sale window has closed.

On the offer stocks page, Reserve submits the selected items to the API. The reservation transaction checks the sale window, availability, and recipient limit. The form shows the server's rejection when an item cannot be reserved.

### Serial availability

The initial version uses on-demand HTTP requests for the serial grid. WebSocket updates are deferred.

- When a numbered reservation returns `409 Conflict`, the client reloads the grid from the API.
- While waiting for a serial to become available, the player can click **Refresh** to reload the grid.

## Users

- **Login.** Seed player and admin accounts for the demo. The server verifies credentials and starts a session.
- **Roles.** Players reserve, buy, and gift items. Admins create offers, set limits, and view stock, orders, and webhook history. The server enforces role permissions and purchase ownership.
- **My purchases.** A player sees their purchased cards, quantities or serial numbers, purchase times, and statuses. A confirmed purchase has a receipt with a QR code that encodes an unguessable receipt ID.
- **Gifts.** The buyer specifies a recipient ID, and the recipient's limit applies from the reservation step. Once payment is confirmed, the gift appears in the recipient's purchases. Mock delivery sends an expiring, single-use claim link. The server checks that the signed-in player is the intended recipient before consuming the link and showing the gift and receipt QR. The receipt stays available in My purchases.
