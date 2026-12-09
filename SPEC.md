# DropVault specification

## System overview

DropVault is a store for limited in-game offers. An operator creates an offer with purchasable stock cards and schedules when its sale opens and ends. A signed-in player selects a card, reserves a quantity or particular serials, and pays for themselves or another player. A signed payment webhook confirms the purchase. Unpaid reservations expire and release the inventory.

One game can have multiple offers, and one offer can contain multiple stock cards. A drop is the offer's scheduled sale. Each stock card has its own inventory and reservations. The local demo uses one currency and one UI language, simulated payments and gift delivery, and a web application.

| Component | Responsibility |
|---|---|
| React application | Storefront and Back office. |
| DropVault API | Express application that owns catalog, inventory, reservations, accounts, orders, and payment history in PostgreSQL. |
| Mock payment provider | Separate local Express process serving fake checkout. It sends signed HTTP webhooks and can delay, replay, and reorder them. It exchanges data with DropVault over HTTP. |

The local startup starts PostgreSQL with `embedded-postgres`, applies migrations, and runs both Node.js server processes. It announces readiness after initialization and stops child processes on exit. `npm run start` serves the built React application from the API, and `npm run dev` uses Vite. The clean-start commands are `npm ci` and `npm run start`. The API loads the [demo accounts and catalog](README.md#demo-data) once per local database before accepting requests. See [Workspaces and local startup](ARCHITECTURE.md#workspaces-and-local-startup).

## Catalog data model

| Term | Meaning and relationship |
|---|---|
| Game | Stored entity with `id` and `name`. One game can have multiple offers. |
| Offer | Stored catalog entity with `id`, `gameId`, `name`, `category`, `priceMinor`, `dropOpensAt`, `dropEndsAt`, and `perPlayerLimit`. One offer can contain multiple Stock records. |
| Drop | The scheduled sale of an offer. The offer's `dropOpensAt`, `dropEndsAt`, and sale `state` describe it. |
| Stock | One purchasable card with `id`, `offerId`, `stockType`, and `stockQuantity`. Each reservation item points to one Stock. |
| Reservation | A buyer's hold with one `reservationId`, `buyerId` from the session, an optional `recipientId` for a gift, `status`, one shared `expiresAt`, and one or more items. Each item identifies its card by `stockId`. |

Game membership, category, unit price, sale times, and purchase limit for a stock card are resolved through its parent offer. Inventory type and quantity are tracked per card.

The [PostgreSQL schema](ARCHITECTURE.md#postgresql-schema) defines the stored entities for catalog, reservations, payments, purchases, and gifting.

The offer response includes `gameId` and `gameName`. Read `gameName` from the linked Game. The offer's sale `state` is `upcoming`, `live`, `sold out`, or `ended`. `remainingStock` is a number, the sum of available units across the cards after accounting for expired reservations. `stocks` is the array of cards returned on the offer details page.

## Technology stack

| Area | Stack |
|---|---|
| Frontend | React, TypeScript, Vite, React Router. |
| UI | Tailwind CSS 4 and shadcn/ui with Radix primitives, wrapped in a DropVault component layer and theme. |
| Backend | Node.js 24, strict TypeScript 5.9, Express 5, Zod 4, PostgreSQL, and `pg`. |
| Tooling | npm workspaces, `embedded-postgres` for PostgreSQL, Playwright for HTTP and browser integration cases, and `node:test` for database migration checks. |

## UI structure

The Storefront and Back office share the same React application and login screen. Paths below describe the proposed browser routes.

| Page | Route | Main behavior |
|---|---|---|
| Sign in | `/login` | Enter seed-account credentials and continue to the area for the authenticated role. |
| Offer catalog | `/` | Show one flat list of offers with the game name as a separate field on each offer. Search, combine offer filters, and select an offer. |
| Offer stocks | `/offers/:offerId` | Show the selected offer's stock cards. Select a card, choose its quantity or serials, and reserve for oneself or a recipient. |
| Checkout | `/checkout/:reservationId` | See the reserved items, total and countdown. Open the provider's page and read the API status on return. |
| My purchases | `/purchases` | View the player's purchases, received gifts, and QR receipts. |
| Gift claim | `/gifts/claim` | Let the signed-in recipient claim the gift once and view its receipt. |
| Back office | `/admin` | List offers and create them with game, name, category, unit price, sale schedule, and purchase limit. Add stock cards, view live counts, and inspect orders and webhook history. |

The provider hosts its own payment page. The DropVault design system uses themed wrappers around the base components. Its two custom extensions are a keyboard-operated four-state serial picker and a single date-time range control that includes the dates and times of both bounds. Serial availability is loaded over HTTP. The player can refresh the grid, and the UI reloads it on a reservation conflict. Back office refreshes stock while a drop is live.

## Authentication and authorization

- Show the sign-in screen before exposing Storefront or Back office data. Use seeded `player` and `admin` accounts.
- Verify credentials on the server and issue a signed `HttpOnly` session cookie. Restore the current session on reload and clear it on sign-out.
- Determine the actor from the server-validated session. Enforce purchase, receipt, reservation, and gift ownership on the server. Apply the shared [API error handling](#api-error-handling) rules.
- The player role can browse and reserve. The admin role uses the Back office routes. An unauthenticated gift holder signs in before claiming. The intended recipient is the only player who can consume the token.
- The mock provider authenticates its webhooks with a signature. Webhook delivery is a server-to-server operation.

### Demo accounts

| User ID | Sign-in email | Role |
|---|---|---|
| `demo-player-1` | `player1@dropvault.test` | `player` |
| `demo-player-2` | `player2@dropvault.test` | `player` |
| `demo-admin` | `admin@dropvault.test` | `admin` |

Both players have the same permissions. Either can buy a gift for the other by supplying the recipient's user ID. The admin manages offers and stock cards and reviews orders in the Back office. The shared demo password is in the [local setup guide](README.md#demo-data).

## API error handling

DropVault API errors use this JSON shape. The client branches on `error.code`. `message` is safe to display and contains no internal details or protected data.

```json
{
  "error": {
    "code": "STOCK_UNAVAILABLE",
    "message": "The selected stock is no longer available."
  }
}
```

| HTTP status | `error.code` | When to return it |
|---|---|---|
| `400 Bad Request` | `VALIDATION_ERROR` | The request body, path, query, or header fails validation. |
| `400 Bad Request` | `INVALID_RECIPIENT` | The supplied `recipientId` does not identify a player. |
| `400 Bad Request` | `IDEMPOTENCY_KEY_REQUIRED` | `POST /api/checkouts` is missing the required `Idempotency-Key`. |
| `401 Unauthorized` | `UNAUTHENTICATED` | A protected request lacks a valid, unexpired session. |
| `401 Unauthorized` | `INVALID_CREDENTIALS` | Sign-in credentials do not match a seeded account. |
| `401 Unauthorized` | `INVALID_WEBHOOK_SIGNATURE` | The webhook signature is missing or fails verification. |
| `403 Forbidden` | `FORBIDDEN` | The authenticated user's role cannot access the endpoint. |
| `404 Not Found` | `NOT_FOUND` | The requested resource does not exist or is private to another player, including a reservation or checkout. |
| `404 Not Found` | `GIFT_CLAIM_UNAVAILABLE` | The claim token is unknown, expired, already used, or belongs to another player. |
| `409 Conflict` | `OFFER_NOT_LIVE` | The sale has yet to open or has ended when the reservation is requested. |
| `409 Conflict` | `STOCK_UNAVAILABLE` | The selected quantity or serials are no longer available. |
| `409 Conflict` | `PURCHASE_LIMIT_REACHED` | The selection would exceed the player's remaining quota. For a gift, use the recipient's quota. |
| `409 Conflict` | `RESERVATION_EXPIRED` | A request to create a new checkout uses a reservation that already expired. |
| `409 Conflict` | `IDEMPOTENCY_KEY_CONFLICT` | The buyer reuses an existing checkout key for a different reservation. |
| `500 Internal Server Error` | `INTERNAL_ERROR` | An unexpected server failure prevents the request from completing. |

Check session and role before looking up private resources. Use identical public error responses for missing and foreign resources, and for all `GIFT_CLAIM_UNAVAILABLE` cases. The SSE endpoint returns the JSON error before opening a stream if admission fails.

Checkout reads return the current outcome as a successful response, including when a payment fails or a reservation expires. A valid replay with the original checkout key returns the existing checkout even after reserve expiry. Repeated creation for the same in-progress reservation also succeeds with its existing checkout ID and `in_progress` status. Accepted webhook deliveries, including repeats, return `{ received: true }`.

## Offers and Reservations API contract

This is the proposed API for the two-page Offer catalog → Offer details flow. Every route requires a session and POST requests use `application/json`. An `offerId` identifies the offer with the sale schedule, and a `stockId` identifies one purchasable card.

| Module | Endpoint | Access | Path params | Query params | Body | Result |
|---|---|---|---|---|---|---|
| Offers | `GET /api/offers` | `player` | — | `q`, `gameIds`, `category`, `minPriceMinor`, `maxPriceMinor`, `state`, `dropOpensAtFrom`, `dropOpensAtTo` | — | Filtered flat list of offers with their game names and `X-DropVault-Server-Time` response header. |
| Offers | `GET /api/offers/:offerId/stocks` | `player` | `offerId` | — | — | `{ offerId, stocks }` for the selected offer. |
| Offers | `GET /api/offers/:offerId/stock-events` | `player` | `offerId` | — | — | Server-Sent Events with current availability counts for the offer's cards. |
| Offers | `GET /api/stocks/:stockId/serials` | `player` | `stockId` | — | — | `200` with `{ stockId, serials }` for the selected numbered card. |
| Offers | `GET /api/admin/offers` | `admin` | — | — | — | `200` with `{ offers, games }`. Offers include schedules and aggregate stock counts. `games` provides the creation form's game options. |
| Offers | `GET /api/admin/offers/:offerId/stocks` | `admin` | `offerId` | — | — | `200` with `{ offerId, stocks }`. Each card includes `id`, `offerId`, `stockType`, `stockQuantity`, `available`, `reserved`, and `sold`. |
| Offers | `POST /api/offers` | `admin` | — | — | `gameId`, `name`, `category`, `priceMinor`, `dropOpensAt`, `dropEndsAt`, `perPlayerLimit` | `201` with the new offer's `id` and saved fields from the request. |
| Offers | `POST /api/offers/:offerId/stocks` | `admin` | `offerId` | — | `stockType`, `stockQuantity` | `201` with the created stock card in the same shape as each `stocks` entry. |
| Reservations | `POST /api/reservations` | `player` | — | — | `recipientId?`, `items: [{ stockId, selection }]` | `201` with `{ reservationId, expiresAt }` shared by all requested items. |
| Reservations | `GET /api/reservations/:reservationId` | `player` who created the reservation | `reservationId` | — | — | `200` with `{ reservationId, items, totalMinor, status, expiresAt }`. |

All catalog filters are optional. An offer matches all supplied criteria. `q` searches for a case-insensitive literal substring of the offer name after trimming surrounding whitespace. A blank `q` uses unfiltered search. Send several games as `?gameIds=g1&gameIds=g2` to include offers from any selected game. Category and computed sale state match exactly.

Price and opening-time ranges include both bounds. Either bound can be sent independently. Price fields use non-negative integer minor currency units. `dropOpensAtFrom` and `dropOpensAtTo` are ISO 8601 timestamps with an explicit time zone and compare instants against `dropOpensAt`. A client can reuse the exact UTC timestamp in the catalog response, including timestamps across calendar year boundaries. Invalid filter values and inverted ranges return `400 VALIDATION_ERROR`. Valid filters with no matches return `{ offers: [] }`. `stockType` is `pooled` or `numbered`.

The catalog response uses an `offers` array. Each entry includes `id`, `name`, `gameId`, `gameName`, `category`, `priceMinor`, `dropOpensAt`, `dropEndsAt`, `state`, and `remainingStock`. Every successful catalog response, including filtered and empty lists, has an `X-DropVault-Server-Time` header in UTC ISO 8601 format with milliseconds, for example `2026-12-08T10:00:00.500Z`. It is the same server instant used to calculate the response's sale states and stock availability, sampled after filter validation. The stocks endpoint returns `offerId` and the selected offer's `stocks`. Each card includes `id`, `offerId`, `stockType`, `stockQuantity`, and `available`.

### Catalog entry and offer stocks response examples

One offer entry in the `offers` array returned by `GET /api/offers`.

```json
{
  "id": "offer_1",
  "name": "Legendary Skins",
  "gameId": "game_1",
  "gameName": "Arena Legends",
  "category": "skin",
  "priceMinor": 1499,
  "dropOpensAt": "2026-12-08T10:00:00+01:00",
  "dropEndsAt": "2026-12-09T10:00:00+01:00",
  "state": "live",
  "remainingStock": 50
}
```

`GET /api/offers/offer_1/stocks` returns the cards used by the offer's stock screen.

```json
{
  "offerId": "offer_1",
  "stocks": [
    {
      "id": "stock_1",
      "offerId": "offer_1",
      "stockType": "pooled",
      "stockQuantity": 50,
      "available": 48
    },
    {
      "id": "stock_2",
      "offerId": "offer_1",
      "stockType": "numbered",
      "stockQuantity": 4,
      "available": 2
    }
  ]
}
```

In this example, `remainingStock` is 48 + 2 = 50. For `pooled`, the player selects a quantity. For `numbered`, `GET /api/stocks/stock_2/serials` supplies the grid. The `serials` array includes every number on the card once in ascending `serialNumber` order. Each entry contains `serialNumber` and `state`. The state is `free`, `reserved_by_me`, `reserved_by_other`, or `sold`. An active hold is `reserved_by_me` for the buyer who created it, including a gift reservation. A serial held by an active reservation becomes free at `expiresAt`. Confirmed sales remain `sold` and visible in the grid. Only `free` serials are selectable. An unknown card or a `pooled` card returns `404 NOT_FOUND`.

### Live stock events

The Offer stocks page loads its cards over HTTP and subscribes to `GET /api/offers/:offerId/stock-events` while open. The authenticated SSE stream sends a current `stock.snapshot` on connection or reconnection, with `offerId` and `stocks: [{ stockId, available }]`. It then sends `stock.updated` with `{ offerId, stockId, available }` to all connected players subscribed to that offer. The UI replaces the displayed count with the absolute `available` value. Serial-specific states continue to come from the serial endpoint.

The API publishes after a successful reservation or expiry commit. An expiry loop inside the API processes elapsed reservations using the same transactional release operation. It publishes the new count after a release even when nobody makes an HTTP request at the deadline. The reserve operation checks availability and expiry against authoritative database state.

### Admin offer list response

Each admin list entry has `id`, `name`, `game: { id, name }`, `dropOpensAt`, `dropEndsAt`, sale `state`, and aggregate `stock: { available, reserved, sold }`. Counts account for expired reservations at read time. `games` contains `{ id, name }` for every game, including games with zero offers. Creating an offer requires a known `gameId` and an end time after the opening time. Invalid fields return `400 VALIDATION_ERROR`. Reading or adding cards for an unknown offer returns `404 NOT_FOUND`.

### Reservation selection

Each item in `items` identifies its stock card by `stockId` and accepts one `selection` variant. The Offer details flow reserves cards from one offer at a time. In this flow, repeating a card or mixing offers returns `400 VALIDATION_ERROR`. An unknown card returns `404 NOT_FOUND`. The server assigns one `reservationId` when it creates the reservation. Checkout and `GET /api/reservations/:reservationId` use that ID for the entire reservation.

| Selection | Example |
|---|---|
| Pooled quantity | `{ "mode": "pooled", "quantity": 2 }` |
| Specific serials | `{ "mode": "serials", "serials": [17, 42] }` |
| One available serial chosen by the server | `{ "mode": "any_available" }` |

For `numbered`, `any_available` selects exactly one free serial. A player can reserve multiple explicitly chosen numbers using `serials`. Every item in the request shares the same transaction and deadline.

Each item returned by `GET /api/reservations/:reservationId` contains `stockId`, `stockType`, and `unitPriceMinor`, plus `quantity` for `pooled` or the exact `serials` for `numbered`. `totalMinor` is the stored total in minor currency units. `expiresAt` is the original UTC timestamp, and `status` is `active`, `expired`, or `confirmed`. A successful response includes `X-DropVault-Server-Time`, the UTC ISO 8601 timestamp used to check the reservation status.

Example request for `POST /api/reservations`

```json
{
  "items": [
    { "stockId": "stock_1", "selection": { "mode": "pooled", "quantity": 2 } },
    { "stockId": "stock_2", "selection": { "mode": "serials", "serials": [17] } }
  ]
}
```

## Module 1 — Offers and stock cards

### UI pages

Offer catalog, Offer stocks, and the Back office offer list and creation form.

### Behavior

- Seed three games and about 150 catalog offers. Schedule at least two seed drops to open during the demo.
- The catalog lists offers with the game name shown on each entry. Selecting an offer opens its stock cards. The player selects a card from this list before reserving.
- Connected players on the same offer see updated card availability through the offer's SSE stream.
- Offer categories are `currency pack`, `skin`, `bundle`, and `battle pass`. The catalog entry displays the offer's game, category, price, opening time, sale state, and remaining inventory.
- An upcoming offer shows a countdown anchored to the catalog API's server time. On a live offer the player can reserve a stock card with available inventory. The API enforces the offer's sale window and the selected card's availability at reserve time.
- The catalog combines search, multiple games, category, price range, offer sale state, and opening date-time range. The opening-time filter is one custom control. Each bound selects its date and time together inside that control. The catalog displays opening times and filter bounds in UTC. The offer details screen lists its cards by offer membership.
- The numbered grid supports keyboard selection and shows free, reserved by me, reserved by another player, and sold. Reload the server's view after `409 Conflict` and on **Refresh**.
- The admin's offer creation form sets the game, name, category, unit price, opening and closing times, and per-player limit. Card creation sets the inventory type and quantity. Numbered cards have unique positive serials from 1 to the configured stock quantity.
- The separate admin list shows states and all three inventory counts. While Back office is open, it refreshes the list and any selected offer's cards every five seconds. Successful creation refreshes the affected data immediately.

### REST API

Use the Offers rows in the [contract table](#offers-and-reservations-api-contract). The Storefront reads player-specific serial availability using the session. The admin list and stock routes expose operator counts. Offers reads inventory availability through Reservations.

### Node.js service

Proposed method names express the operation at the route boundary. `listCatalogOffers` applies filters and returns the matching offers with their game names. `listOfferStocks` reads the selected offer's cards. `listStockSerials` gets serial states for the viewer. `createOffer` persists the schedule, and `createStock` adds a card to an offer and initializes its inventory. `listAdminOffers` provides the operator list, and `listAdminOfferStocks` reads cards with their individual inventory counts.

### Acceptance

The catalog and serial grid show server state and the agreed filters. The Storefront and Back office enforce their respective roles on the API. Offer creation, live counters, and the UI refresh paths pass the following cases.

### Test cases

| ID | Scenario and expected result |
|---|---|
| CAT-01 | As a player call `GET /api/offers`. Verify `offers[]` covers the three seeded games and about 150 offers. Compare IDs, names, game IDs and names, categories, prices, drop timestamps, states, and remaining counts with fixtures. |
| CAT-02 | Send each filter and matching combinations to `GET /api/offers`. Verify exact offer IDs for case-insensitive literal offer-name search, two repeated `gameIds`, intersected criteria, equal price bounds, single bounds, and an empty result. For invalid values or inverted ranges expect `400 VALIDATION_ERROR`. |
| CAT-03 | Set both date-time bounds inside one UTC range control and verify the corresponding ISO 8601 query parameters. Offers opening exactly on either bound or between them appear. Offers just outside are absent. Change the time within the same date and verify the result changes. |
| CAT-04 | Read an offer through `GET /api/offers` just before its opening and check `upcoming`, the `X-DropVault-Server-Time` header and the catalog countdown. `POST /api/reservations` returns `409 OFFER_NOT_LIVE`. At opening, the catalog reports `live` and the eligible reservation succeeds. With browser clocks 30 seconds behind and 30 seconds ahead of the API, verify the countdown and opening refresh follow API time in both cases. |
| CAT-05 | Sell the last unit of one offer and end a second offer while some units remain. `GET /api/offers` shows `sold out` with zero remaining stock and `ended` respectively. `POST /api/reservations` returns `409 STOCK_UNAVAILABLE` for the sold-out offer and `409 OFFER_NOT_LIVE` for the ended offer. |
| CAT-06 | Call `GET /api/offers`, `GET /api/offers/:offerId/stocks`, `GET /api/stocks/:stockId/serials`, and `GET /api/offers/:offerId/stock-events` as a player, an admin, and signed out. The player can read or subscribe. The admin receives `403` and the signed-out caller receives `401` without receiving data or opening an event stream. |
| CAT-07 | With two games and several offers, verify a filter narrows the offer list. Open one offer and call `GET /api/offers/:offerId/stocks`. Verify `{ offerId, stocks }` contains exactly that offer's cards, each with `id`, `offerId`, `stockType`, `stockQuantity`, and `available`. At the same inventory state, the sum of `available` equals the catalog entry's `remainingStock`. |
| INV-02 | Call `GET /api/stocks/:stockId/serials` as two different players. Check the requested `stockId` and one entry per serial in ascending order. The same active hold is `reserved_by_me` for the buyer and `reserved_by_other` for the second player. Confirmed serials remain `sold` after the original hold deadline. Check `404 NOT_FOUND` for a pooled or unknown card. Navigate the grid by keyboard and verify only free numbers are selectable for a new reservation. |
| INV-06 | Lose a race for a serial that appeared free. Upon `409 STOCK_UNAVAILABLE`, the UI reloads the grid and displays the authoritative state. |
| INV-07 | Expire a held serial and press **Refresh**. The UI reloads availability, the card's displayed available count matches the number of free serials in the response, and the player can select the freed serial. |
| INV-08 | Connect two player sessions to `GET /api/offers/:offerId/stock-events`. Each receives `stock.snapshot` with `offerId` and `stocks: [{ stockId, available }]`. Make a pooled reservation and verify both receive `stock.updated` with the affected IDs and the reduced absolute count. Advance server time past expiry and observe the restored count without a client HTTP request. Reconnect and compare the snapshot with the current stock response. |
| INV-09 | Subscribe two players to offer A and a third player to offer B using `GET /api/offers/:offerId/stock-events`. Verify each receives its own offer's snapshot. Reserve on A and let the hold expire; both A subscribers receive the reduced and restored counts. The connected B subscriber receives neither event for A. |
| ADM-01 | As admin, send `gameId`, `name`, `category`, `priceMinor`, `dropOpensAt`, `dropEndsAt`, and `perPlayerLimit` to `POST /api/offers`. Check the saved values and the player catalog entry. Use the created offer's ID as `offerId` in `POST /api/offers/:offerId/stocks` twice, once per type, with the type and quantity in the body. Both cards belong to the created offer. The numbered card has exactly the unique serials from 1 through `stockQuantity`. |
| ADM-02 | While Back office is open, run the [inventory counter fixture](#adm-02-inventory-counter-fixture). Compare each card's exact `available`, `reserved`, and `sold` in `GET /api/admin/offers/:offerId/stocks` with the expected tuple. Check that `GET /api/admin/offers` returns the exact aggregate, equal to the sum of the cards, plus the expected schedule and live state. At each step, verify the displayed counts update on the five-second polling cycle without reloading the page. The control offer and its card retain their counts. |
| DS-01 | Confirm the themed component layer, keyboard serial picker, and combined date-time range control through the working UI and code. |

#### ADM-02 inventory counter fixture

Use one live offer with a pooled card of five units and a numbered card of three units. Set a limit that permits the requests. Seed a second live offer with one four-unit pooled control card. Its card and offer aggregate must stay at `(4, 0, 0)` throughout. Each tuple lists `(available, reserved, sold)`.

| Step | Pooled | Numbered | Offer aggregate |
|---|---|---|---|
| Before reservation | (5, 0, 0) | (3, 0, 0) | (8, 0, 0) |
| Reserve two pooled units and serial 1 in one reservation | (3, 2, 0) | (2, 1, 0) | (5, 3, 0) |
| Confirm that reservation by signed webhook | (3, 0, 2) | (2, 0, 1) | (5, 0, 3) |
| Reserve one pooled unit and serial 2 in a new reservation | (2, 1, 2) | (1, 1, 1) | (3, 2, 3) |
| Let the second reservation expire unpaid | (3, 0, 2) | (2, 0, 1) | (5, 0, 3) |

## Module 2 — Reservations

### UI pages

The Reserve action for a stock card on Offer details and the Checkout screen with its reservation countdown and expiry state.

### Behavior

- A player can select units from several cards of one offer and submit them as one reservation. Each item holds a pooled quantity, specific serials, or one available serial chosen by the server. The server reserves all requested items in one transaction. A conflict on any item leaves the inventory and quota intact.
- The server sets `expiresAt` when it creates the reservation. The lifetime is configurable and defaults to seven minutes. The original deadline survives reloads and checkout re-entry. Checkout measures time remaining using the reservation API's server timestamp and a monotonic timer. Expiry is driven by server time even when the browser is closed.
- The server uses the session player as the purchaser. The per-player limit is configured per offer and applies across all of its stock cards. Count active reservations and confirmed purchases for that offer against the buyer's quota or, for a gift, the recipient's quota.
- Reserve under a PostgreSQL transaction that checks the applicable offer sale window, each selected card's inventory, and quota together. Inventory and the limit remain consistent under parallel requests.
- Use the deadline when reading availability and quota so elapsed reservations can release their stock for other players. Evaluate eligibility after acquiring the transaction lock. The API expiry loop persists releases and publishes updated availability after commit. Use the same transaction boundary for recording the confirmed purchase and moving reserved units to sold.

| Reservation status | Meaning |
|---|---|
| `active` | The units are held for the buyer and the server time is before `expiresAt`. |
| `expired` | The hold reached `expiresAt` without confirmation. Its units are available again. |
| `confirmed` | A valid signed payment webhook confirmed the purchase within the reservation window. Its units remain sold after the original deadline. |

### REST API

Use the two [Reservations routes and selection variants](#offers-and-reservations-api-contract). Successful creation supplies the reservation identifier and deadline. Retrieval is scoped to the creator and preserves the deadline. The server validates positive quantities, distinct selected serials, mode compatibility, and the recipient. Use the [shared error codes](#api-error-handling) to distinguish sale-window, availability, and quota conflicts. Refresh stock after `STOCK_UNAVAILABLE` and show a limit message after `PURCHASE_LIMIT_REACHED`.

### Node.js service

Proposed methods are `reserveUnits` to validate and create the whole hold, `getReservationForBuyer` to read it for checkout, `releaseExpiredReservations` to release eligible inventory, `getInventorySnapshot` to report current counters, and `confirmReservationAsPurchase` to record a purchase within the payment transaction. The database is the authority for stock and quota.

### Acceptance

Each numbered unit is sold once at most. Stock never becomes negative. Available, reserved, and sold units reconcile to configured quantity. Quota holds even before payment under simultaneous direct and gift reservations.

### Test cases

| ID | Scenario and expected result |
|---|---|
| INV-01 | Send an item with `{ mode: "pooled", quantity: 2 }` to `POST /api/reservations`. Read the returned reservation ID and verify that the item has quantity 2. Compare admin counters after reservation and payment. Two units move from available to reserved to sold exactly once. |
| INV-03 | Send a numbered item's `selection.serials` through `POST /api/reservations` with a number held by another player, then with one already sold. Expect `409 STOCK_UNAVAILABLE` each time. The serial grid and inventory read endpoints keep the original state. |
| INV-04 | Send `selection: { mode: "any_available" }` through `POST /api/reservations`. Read the returned ID using `GET /api/reservations/:reservationId` and verify exactly one serial from the previously free set. It survives into purchase history. Repeat when no serial is free and expect `409 STOCK_UNAVAILABLE`. Race against a specific selection of the last serial and confirm at most one purchase. |
| INV-05 | Use `POST /api/reservations` to request a pooled quantity and, separately, several explicit numbered serials. Verify that success holds the full selection. Repeat with insufficient quantity or a mix of free and occupied serials. Expect `409 STOCK_UNAVAILABLE` and unchanged inventory and quota. |
| RES-01 | For the default lifetime and a configured alternative, create a reservation and verify the returned `expiresAt`. Load checkout using `reservationId` and verify that `GET /api/reservations/:reservationId` returns the same deadline after reload. With the browser clock eight minutes ahead and eight minutes behind, verify the same countdown from API time and the status change at expiry. |
| RES-02 | As the reservation creator, call `GET /api/reservations/:reservationId` before and at the deadline. The response includes the items, total, original `expiresAt`, and `active` then `expired`. A separately confirmed reservation still returns `confirmed` after its deadline. |
| RES-03 | Expire pooled and numbered holds using controlled time. Verify the increased `available` via `GET /api/offers/:offerId/stocks` and the freed number in `GET /api/stocks/:stockId/serials`. A different player can reserve the released inventory and the original buyer can use the released quota. |
| RES-04 | In one `POST /api/reservations` request, send `items[]` with a pooled quantity and an explicitly numbered item. Verify that the response returns one `reservationId` and one `expiresAt`, and reading that ID returns both exact selections. Repeat with one unavailable item and expect `409 STOCK_UNAVAILABLE` with no partial hold, no inventory change, and no quota consumption. |
| RES-05 | Try `POST /api/reservations` signed out and as an admin. Expect `401` and `403` respectively. Read a player's reservation as its creator, as a different player, as an admin, and signed out. Only the creator receives the details. A different player receives `404 NOT_FOUND`, matching the response for an unknown reservation. The admin receives `403 FORBIDDEN` and the signed-out request receives `401 UNAUTHENTICATED`. |
| RES-06 | As a signed-in player, send separate invalid `POST /api/reservations` requests with empty `items`, a repeated stock card, cards from two offers, pooled `quantity` of zero or less, duplicate serials in one selection, a selection mode incompatible with the stock type, and an unknown `recipientId`. Expect `400 VALIDATION_ERROR` for invalid selections and `400 INVALID_RECIPIENT` for the unknown player. Verify that no reservation, inventory hold, or quota consumption results. |
| RES-07 | Establish valid player and admin sessions, save their cookies, then advance server time past session expiry. Explicitly send the expired player cookie to `GET /api/offers/:offerId/stock-events`, `POST /api/reservations`, and `GET /api/reservations/:reservationId`. Send the expired admin cookie to `GET /api/admin/offers`. Each request returns the contract's `401` for expired sessions; the stream sends no events, no protected data is returned, and no new reservation is created. |
| LIM-01 | Set distinct `perPlayerLimit` values via `POST /api/offers`. Use `POST /api/reservations` to exhaust one player's quota across cards of the first offer. An extra request for a stocked card of that offer returns `409 PURCHASE_LIMIT_REACHED`. Another offer and another player retain independent quotas. |
| PF-01, PF-02, PF-04 | Run the exact concurrency and expiry scenarios in [proof tests](#four-proof-tests). |
| GFT-04, GFT-05 | Check recipient quota before payment and independently of gift claim. See [Users](#module-4--users). |

## Module 3 — Payments

### UI pages

Checkout, the provider's fake payment page, and the checkout result after returning to DropVault. The Back office orders view includes payment status and webhook history.

The fake payment page exposes three buttons:

| Button | Mock provider behavior |
|---|---|
| **Succeed** | Send a signed `succeeded` webhook. |
| **Fail** | Send a signed `failed` webhook. |
| **Slow** | Schedule a signed `succeeded` webhook after a delay. The checkout displays `in_progress` while it waits for the event. |

The buttons ask the mock provider to produce an outcome. The DropVault UI reads the actual status from the API after returning.

### Behavior

- Create a Checkout from an owned, active reservation. The UI passes the `reservationId` returned by `POST /api/reservations`. The API reads the amount from the reservation, creates the provider session, and returns the checkout ID and provider URL.
- Require an `Idempotency-Key` on checkout creation. The client generates one key per logical checkout request and reuses it on retries. The API scopes keys to the buyer. A retry with the same key and `reservationId` returns the existing `checkoutId` and current status. Reusing the key for a different reservation returns `409 IDEMPOTENCY_KEY_CONFLICT`.
- Before sending the first request, store the key in `sessionStorage` by `reservationId` so it survives a page reload in the same tab. Save the `checkoutId` there once returned. After reload, use the saved ID to fetch `GET /api/checkouts/:checkoutId`, or retry creation with the saved key when the ID has yet to arrive. The API persists the buyer's key-to-checkout association and checkout outcome in PostgreSQL. The UI restores the current outcome from the API.
- Concurrent or repeated creation requests for the same in-progress reservation reuse its checkout, including requests with a different key. The checkout status is `in_progress` during provider session creation and while awaiting the payment result. The UI can read the existing checkout for the URL when available and for the payment outcome. Retrying preserves the reservation deadline.
- The mock sends signed webhooks over HTTP and can replay and reorder them. Delay delivery with a timer for the demo. Integration tests control delivery and the clock.
- Verify the signature over the submitted body. Record the event identifier, history, and outcome in PostgreSQL. Record valid success and switch eligible stock from reserved to sold in the same transaction. The order and its receipt are created once.
- While the reservation is active, a valid `failed` webhook records the failed attempt and sets the current checkout status to `failed`. The reservation stays active with its original `expiresAt`. A valid `succeeded` for the same payment can still confirm the purchase before that deadline. At `expiresAt`, a reservation without confirmation expires and releases all its units.
- A valid success can confirm an existing active hold after the offer closes if the server accepts the payment before the hold's original `expiresAt`.
- Further deliveries for a confirmed payment, including `failed` and success replays after `expiresAt`, preserve the confirmed order and sold inventory. For a payment without a confirmed purchase, a valid `succeeded` at or after `expiresAt` follows the late-payment policy.
- For a late success, persist the pending refund outcome and perform one full refund at the mock provider using a stable key for the payment. Record the provider result in a separate transaction. Replays reuse the same key and preserve any sale to another player. The UI shows the expired reservation and actual refund status.

### REST API

Errors follow the [shared format and codes](#api-error-handling).

| Endpoint | Access | Path params | Query params | Headers | Body | Result |
|---|---|---|---|---|---|---|
| `POST /api/checkouts` | Player who created the reservation | — | — | `Idempotency-Key` | `{ reservationId }` | `201` for a new checkout or `200` for an existing checkout, with `checkoutId`, `status`, and `checkoutUrl` when available. |
| `GET /api/checkouts/:checkoutId` | Checkout owner | `checkoutId` | — | — | — | `200` with `checkoutId`, `reservationId`, current `status`, `checkoutUrl` when available, `refundStatus` when a late-payment refund is recorded, and `orderId` when confirmed. |
| `POST /api/checkouts/webhook` | Mock provider | — | — | `X-Webhook-Signature` | `{ eventId, providerPaymentId, type }`, where `type` is `succeeded` or `failed` | `200` with `{ received: true }` for an accepted delivery, including an already processed event. |
| `GET /api/admin/orders` | `admin` | — | — | — | — | `200` with `{ orders: AdminOrder[] }`, including payment status and webhook history for each order. |

Checkout `status` is `in_progress`, `failed`, `confirmed`, or `expired`. When present, `refundStatus` is `pending`, `succeeded`, or `failed`. The mock provider returns the browser to `/checkout/:reservationId` in the same tab. DropVault reads the outcome from its checkout API.

Each `AdminOrder` contains `orderId`, `buyerId`, `ownerId`, `purchasedAt`, `totalMinor`, `paymentStatus`, `items`, and `webhookEvents`. Items use the [Purchase item shape](#module-4--users). The buyer pays for the reservation and the owner receives the purchase. Each webhook entry contains `eventId`, `type`, `outcome`, and `receivedAt`. The API returns orders from newest to oldest and each order's webhook history from oldest to newest.

### Node.js service

| Method | Responsibility |
|---|---|
| `createCheckout` | Resolve retries by buyer and idempotency key and reuse an in-progress checkout for the reservation. For a new checkout, verify the caller owns an active reservation and use the checkout ID as a stable idempotency reference when creating the provider session. |
| `getCheckoutStatus` | Read the checkout owner's current payment, order, and refund status. |
| `processPaymentWebhook` | Verify the signature, deduplicate the event, and persist the outcome. For timely success, confirm the reservation and its order in the same transaction. |
| `refundLatePayment` | Ask the mock provider for an idempotent refund and record the result. |
| `listOrdersForAdmin` | Read orders with payment status and webhook history for Back office. |
| `simulatePaymentOutcome` | On the mock provider, handle the three button choices and send the signed event immediately or after the configured delay. |

### Acceptance

A signed success for an eligible reservation creates one purchase. Duplicate, late, and reordered deliveries preserve stock and order invariants. Invalid signatures preserve the stored state.

### Test cases

| ID | Scenario and expected result |
|---|---|
| PAY-01 | Send the owner's active `reservationId` and an `Idempotency-Key` to `POST /api/checkouts` and open the returned `checkoutUrl`. Press **Succeed** and return before the success webhook arrives. `GET /api/checkouts/:checkoutId` shows `in_progress` until the signed event confirms one order. Check that the `checkoutId` is saved in `sessionStorage`. Reload and verify the UI uses that exact ID in its GET, shows the same `orderId` and confirmed outcome, and sends zero additional checkout creation requests. |
| PAY-02 | For an active reservation, press **Fail** and let the mock provider deliver a signed `failed` webhook. Check that the checkout shows `failed` with no confirmed order or sale, the reservation is still `active` with its original `expiresAt`, and its units remain held. Advance the server clock to `expiresAt` without a valid `succeeded` delivery. The reservation becomes `expired` and all its units return to available stock. |
| PAY-03 | Press **Slow** and close the browser. The provider still delivers the delayed success event and the API applies the timely or late outcome. |
| PAY-04 | Deliver success before, at, and after the deadline on separate fixtures. Timely success confirms the purchase. At and after the deadline, use the late-payment policy. Separately, reserve before the offer closes and deliver success after it closes but before the hold's original deadline. Expect one confirmed purchase. |
| PAY-05 | Use the mock provider to delay, replay, and reorder events for one payment. Check the observed delivery order. In a separate `failed` → `succeeded` case, deliver a signed `failed`, check that the reservation stays active with its original deadline, then deliver a valid signed `succeeded` for the same payment before `expiresAt`. Exactly one order is confirmed and the held units move from reserved to sold once. Replaying the success preserves that result, including after `expiresAt`. Use PF-03 for `succeeded` → `failed`. |
| PAY-06 | Let A's reservation for the last unit expire and let B buy that unit. Use the mock provider to deliver a valid signed `succeeded` for A 30 seconds after `expiresAt`, then replay the same event. Verify one completed refund for the full amount of A's payment at the mock provider and the matching checkout refund status. After replay, the refund count remains one, A has no confirmed order for the payment, B's sale stays confirmed, and available stock stays at zero. |
| PAY-07 | Delay provider session creation. Wait for the initial POST to reach the API, then reload before its response arrives. Compare the original and retry headers to verify the UI sent the same saved key and `reservationId`. Also send a fresh key for that same reservation. Both reuse the server's original `checkoutId` and return `in_progress`. Verify one provider session, an unchanged reservation deadline, and a checkout URL from `GET /api/checkouts/:checkoutId` once ready. Reuse the original key for a second active reservation owned by the same buyer and expect `409 IDEMPOTENCY_KEY_CONFLICT` without another checkout. |
| PAY-08 | Confirm a checkout by signed webhook. Repeat `POST /api/checkouts` with the original key and reservation, including after the original `expiresAt`. Each replay returns the same `checkoutId` and confirmed outcome, with no additional provider session or order. |
| PAY-09 | Use the same literal `Idempotency-Key` as two different buyers, each with a separate active reservation that buyer owns. Each buyer receives a distinct checkout linked to their own reservation and provider session. |
| PAY-10 | As the reservation creator, call `POST /api/checkouts` for an active reservation without `Idempotency-Key` and expect `400 IDEMPOTENCY_KEY_REQUIRED`. After the reservation expires, use a fresh key and expect `409 RESERVATION_EXPIRED`. Neither request creates a checkout or provider session. |
| SEC-01 | Call `POST /api/checkouts/webhook` with missing and invalid signatures, including a body altered after signing. Expect `401 INVALID_WEBHOOK_SIGNATURE` and unchanged payment, stock, order, and receipt state. A subsequent valid delivery succeeds. |
| ADM-03 | As admin, call `GET /api/admin/orders` for known orders of both stock types. Player, quantity or serials, time, status, and associated webhook history match the recorded order. |
| PF-03 | Run the duplicate and late failure scenario in [proof tests](#four-proof-tests). |

## Module 4 — Users

### UI pages

Sign in, My purchases with receipt QR, and Gift claim. Back office access uses the admin role.

### Behavior

- Seed working player and admin accounts. Check credentials and identity ownership on the server. Restore the user's role on reload and support sign-out.
- In My purchases, show the purchased card, quantity or serials, purchase time, status, and receipt. A QR code encodes the unguessable receipt ID.
- A purchaser can supply another player's ID. A confirmed gift appears in the recipient's purchases as soon as payment is confirmed. Mock delivery creates one link in the recipient's demo inbox. The link can be used once within 24 hours of payment confirmation.
- Claiming checks the intended signed-in recipient and consumes the token atomically. An unauthorized visit preserves the unused token. Receipt access from My purchases remains available after claim or link expiry.

### REST API

These endpoints take no path or query parameters. Requests with a body use `Content-Type: application/json`. Errors follow the [shared format and codes](#api-error-handling).

| Endpoint | Access | JSON body | Success response |
|---|---|---|---|
| `POST /api/session` | Before sign-in | `{ email, password }` | `200` with `{ userId, role }` and a signed `HttpOnly` session cookie. |
| `GET /api/session` | `player`, `admin` | — | `200` with `{ userId, role }` from the current session. |
| `DELETE /api/session` | `player`, `admin` | — | `204` with no body. Clears the session cookie. |
| `GET /api/purchases` | `player` | — | `200` with `{ purchases: Purchase[] }` for the player identified by the session. |
| `GET /api/gifts/inbox` | `player` | — | `200` with `{ gifts: [{ orderId, claimPath, expiresAt }] }` for the signed-in recipient's unused, unexpired demo deliveries. |
| `POST /api/gifts/claim` | Intended recipient signed in as `player` | `{ token }` | `200` with the claimed `Purchase`. Consumes the token atomically. |

The demo inbox provides a relative `claimPath` such as `/gifts/claim#token=K7m4sQ2x9Vt3Rb6Np8FzY1WcLa5Jd0HueXvBTqZiPEA` only to the intended recipient. The UI reads the token from the URL fragment, retains it through sign-in, and submits it when the recipient selects **Claim gift**. At the link's `expiresAt`, it expires. Used, expired, unknown, and another player's tokens all return `404 GIFT_CLAIM_UNAVAILABLE` to a signed-in player.

Example request body for `POST /api/gifts/claim`.

```json
{
  "token": "K7m4sQ2x9Vt3Rb6Np8FzY1WcLa5Jd0HueXvBTqZiPEA"
}
```

Example `200` response. This is the same `Purchase` object the recipient sees in `GET /api/purchases`.

```json
{
  "orderId": "order_2",
  "purchasedAt": "2026-12-08T18:12:00+01:00",
  "status": "confirmed",
  "totalMinor": 1499,
  "receiptId": "170e7cf5-9121-4ad3-99e9-e637faa46e34",
  "items": [
    {
      "offerId": "offer_1",
      "offerName": "Legendary Skins",
      "stockId": "stock_2",
      "stockType": "numbered",
      "serials": [17]
    }
  ]
}
```

For `numbered` items, `serials` lists the purchased numbers. For `pooled` items, `quantity` gives the number of purchased units. The UI generates the receipt QR from `receiptId`.

### Node.js service

Proposed methods are `signIn`, `readSession`, `signOut`, `listPlayerPurchases`, `issueGiftClaim`, and `claimGift`. Purchase history uses the owner recorded at confirmation. Use unpredictable receipt IDs and tokens. Server-side checks protect both reads and token consumption.

### Acceptance

Player and admin access is enforced on the API. Players can see only their own purchases and receipts. A valid gift link works once for the authorized recipient, and purchased gifts remain visible independently of the link.

### Test cases

| ID | Scenario and expected result |
|---|---|
| PLY-01 | Sign in as a seeded player and view purchases for both stock types. Displayed fields match the recorded orders. Invalid credentials return `401 INVALID_CREDENTIALS`. |
| PLY-02 | Give players A and B one confirmed purchase each, then have A buy a gift for B. Call `GET /api/purchases` in separate sessions for A and B. Each response contains only that player's purchases and receipt IDs, with the gift visible only to B. Repeat signed out and expect `401` with no purchase or receipt data. |
| PLY-03 | Read two purchases from `GET /api/purchases` and verify that their `receiptId` values are distinct. Decode both QRs displayed in My purchases and compare each decoded value with the corresponding `receiptId`. |
| PLY-04 | Sign in as a seeded player and reload the page. Verify that `GET /api/session` returns `200` with the same `userId` and `role` and that the UI restores the session. Sign out via `DELETE /api/session` and expect `204` and a cleared session cookie. With the same browser, call `GET /api/session` and `GET /api/purchases` and expect `401` from both. |
| GFT-01 | Buy a gift for B. B sees the gift in purchases and exactly one claim link in the demo inbox before claiming. A's inbox does not contain B's link. Claim shows the same receipt and QR. |
| GFT-02 | Repeat a claimed link and race two claims of a fresh token. Exactly one claim succeeds per token. Other requests return `404 GIFT_CLAIM_UNAVAILABLE`. The recorded purchases and receipts stay the same. |
| GFT-03 | Compare a valid token with expired and unknown tokens. The valid token succeeds, and the other two return the same `404 GIFT_CLAIM_UNAVAILABLE` response. The paid gift and receipt remain in the recipient's purchases after expiry. |
| GFT-04 | Spend B's quota across own purchases and gifts. Additional own or gift requests for B return `409 PURCHASE_LIMIT_REACHED` before claim and after link expiry. The purchaser's own quota is independent. |
| GFT-05 | Race direct reservations and gifts for B with a limit of 2. At most two units are reserved for B before payment and at most two are confirmed. Rejected requests leave no additional purchase or consumed stock. |
| GFT-06 | Open B's valid gift link as a guest and as signed-in player A. Neither visit redeems the gift. In A's session, send the token from that link directly to `POST /api/gifts/claim` as `{ token }`. Expect `404 GIFT_CLAIM_UNAVAILABLE` without purchase or receipt data. Then sign in as B, open the same link, and claim the gift with the same token. B gets `200` with the purchase and its existing `receiptId`. |
| ADM-04 | Open Back office and call `GET /api/admin/offers`, `GET /api/admin/offers/:offerId/stocks`, `POST /api/offers`, `POST /api/offers/:offerId/stocks`, and the protected admin order history as a player and signed out. Expect `403` for the player and `401` when signed out. Verify that refused requests expose no protected records and apply no changes. As admin, verify successful reads and creation. |
| SEC-02 | Review random IDs and token generation. Check that endpoints enforce ownership and prevent enumeration of protected receipts and claims. |

## Integration test infrastructure

Write each automated Playwright case in a `*.spec.ts` file and include its ID from this specification in the title. Tag payment cases with `@payments`. [Playwright configuration](playwright.config.ts)

| Location | Purpose |
|---|---|
| `tests/integration/` | HTTP scenarios in the Playwright `api` project. Create the directory with the first HTTP case. |
| `web/tests/live/` | React scenarios in the Playwright `browser` project. The fixtures serve the app through Vite and proxy `/api` to the test API. |
| `tests/infrastructure/` | Smoke tests for the Playwright stack. |
| `tests/fixtures.ts` | Shared Playwright fixtures for the API, database, mock payment provider, and clock. |
| `api/tests/` | PostgreSQL migration checks run with `node:test`. |

Each Playwright worker uses one PostgreSQL server. Each case using the API fixture gets its own database with migrations applied, and the fixture drops it after the case. Seed the data required by the scenario and use separate request or browser contexts for different users. The `providerURL` fixture starts the mock provider in a separate process on demand. For deadline cases, inject `serverClock.now` into the service and advance time with `serverClock.set(...)`.

From the repository root, install dependencies with `npm ci` and install Chromium with `npx playwright install chromium`.

| Command | Runs |
|---|---|
| `npm run test:infra` | Smoke tests for PostgreSQL, the API, the mock provider, and Chromium. |
| `npm run test:integration` | HTTP and browser integration cases. |
| `npm run test:integration -- --grep RES-01` | Cases with `RES-01` in the title. |
| `npm run test:payments` | Integration cases tagged `@payments`. |
| `npm run test -w api` | PostgreSQL migration checks. |

## Four proof tests

Run these through the working stack. Use isolated offer and player fixtures and real HTTP delivery from the mock provider. Concurrent attempts start together. Read authoritative stock and purchase state when checking the outcome.

| ID | Scenario | Required result |
|---|---|---|
| PF-01 | 500 parallel reserve-and-pay attempts for one unit each against a pooled stock card with 50 units. Use enough distinct buyers to exercise stock. | Exactly 50 confirmed purchases and final `available / reserved / sold = 0 / 0 / 50`. Stock never becomes negative or oversold. |
| PF-02 | Race for the same serial. Separately submit 20 parallel requests from one player with a limit of 2 and sufficient inventory. | The serial has one winner and one sale. The player acquires at most 2 units. Check the accepted holds before payment and the confirmed purchases afterward. |
| PF-03 | Deliver the same `succeeded` webhook three times and then a late `failed` for that payment. | One confirmed order and the correct stock. Inventory moves from reserved to sold once. |
| PF-04 | Move a controlled server clock through an unpaid hold's deadline. | The inventory becomes available again and another player can reserve it. The test completes without waiting for wall-clock expiry. |

## Project acceptance and deliverables

| ID | Criterion |
|---|---|
| RUN-01 | Follow the README on a clean machine. The frontend, API, mock provider, and demo data are ready in no more than two commands and less than 10 minutes. Seeded logins work. |
| RUN-02 | The [Claude verify skill](.claude/skills/verify-dropvault/SKILL.md) uses `npm run verify` to check the running demo API and mock provider, then run only PF-01 through PF-04 over HTTP using isolated standard API and mock-provider processes, per-case databases and a controlled server clock. It reports each observed result and stock count and fails if a proof fails, is skipped, or is missing. |
| RUN-03 | Demonstrate at least two drops opening and their cards becoming available. Prepare for the 60-minute review to explain the code and work with Claude on it. |
| ART-01 | Submit one public GitHub repository with the working application, mock provider, seeds, and four automated proofs. Use the real history from an empty repository and preserve it without squash. |
| ART-02 | README describes the product, setup, test logins, and actual cuts with reasons. |
| ART-03 | Include `CLAUDE.md` and use Claude Code as the primary development tool. Describe its setup and a real error and how it was caught in the AI workflow section of `DECISIONS.md`. |
| ART-04 | Preserve the main Claude prompts verbatim and in order in `AI_LOG.md`, or include exported Claude Code sessions. |
| ART-05 | Describe one operator capability. The proposed feature is a list of late payments and refunds that need attention. Implementation is optional. |
| ART-06 | The brief budgets 4–6 hours of work and two days from receipt for submission. Use the candidate brief for requirements and disclose review material for the same assignment if encountered. |
| SEC-03 | Keep credentials and signing secrets in runtime settings. Review tracked files and the history intended for publication. Test logins are seeded demo accounts. |

OpenAI Codex in the desktop app was the primary tool used for this implementation. [AI_LOG.md](AI_LOG.md) contains the Codex development record. The Claude Code requirements in ART-03 and ART-04 remain open.

### Written decisions and KPIs

`DECISIONS.md` captures the options, choice, and trade-off for each of the seven brief decisions. Keep the final decisions consistent with the implementation.

| ID | Required entry |
|---|---|
| DEC-01 | Inventory representation for pooled and numbered stock. The working proposal is pooled capacity plus reservation and sale records, and distinct rows for numbered units. |
| DEC-02 | Concurrent reservation and quota checks. The working design uses a PostgreSQL transaction to enforce one player quota per offer across all of its cards. Confirm the locking key for concurrent updates. |
| DEC-03 | Reservation storage and expiry. Store the deadline in PostgreSQL and use it in availability, reserve, and payment operations. Recorded expiry is applied consistently under concurrent writes. |
| DEC-04 | Idempotency, event ordering, and payment outcomes. Verify and record event IDs. A failed attempt leaves the active reservation eligible for a later success before its original deadline. Record failures after confirmation without reversing the sale. |
| DEC-05 | Late success after resale. Refund the original payment in full through the mock exactly once across deliveries of the same event. Preserve the other player's sale and record what the original player sees. |
| DEC-06 | Cache candidates, keys, TTL, and invalidation. The first version uses live database reads for inventory, quota, and payment status. Document the static catalog metadata candidate and its invalidation policy. |
| DEC-07 | PostgreSQL as the authoritative store and the transactional and uniqueness guarantees used by the implementation. |
| KPI-01 | Catalog and reserve latency goals and the risks to each. |
| KPI-02 | Implemented security and production follow-ups such as rate limiting, bot protection, and validation depth. |
| KPI-03 | Half a page on 300,000 players arriving in 10 seconds for 10,000 units. Explain what fails first, what changes, and which AWS services would run the scaled system. |
| KPI-04 | One operator KPI, such as time from accepting a signed webhook to persisting its outcome. |

## Implementation sequence

1. Establish the local startup, schema migrations, demo accounts, and one failing pooled reserve-to-pay scenario.
2. Implement pooled reservation and webhook confirmation, then exercise the pooled and webhook proofs.
3. Implement numbered stock, quota checks, gift recipient accounting, and expiry with controlled time. Complete the other two proofs.
4. Deliver the themed catalog, serial picker, unified date-time filter, and checkout.
5. Deliver sign-in, purchases, receipt QR, gifting, and Back office. Complete the clean-start and verification checks and prepare the written deliverables.

Optional work includes a stock meter, a waiting room, manual refund, and additional player or operator tools. Prioritize the working MVP and its proof tests.
