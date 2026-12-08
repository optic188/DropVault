# DropVault architecture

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

Planned command `npm run test:payments` runs the payment suite independently. The integration cases use the real API, mock provider, and an isolated PostgreSQL database. Time-dependent tests control the clock.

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

### Stock card behavior

- **Upcoming** shows a countdown to opening.
- **Live** shows the available stock and enables the Reserve button when units are available.
- **Sold out** shows that reservations are unavailable.
- **Ended** shows that the sale has closed.

### Stock card states

- `upcoming` — the drop has yet to open.
- `live` — the drop is open.
- `sold out` — the card has sold out.
- `ended` — the sale window has ended.

### Serial availability

The initial version uses on-demand HTTP requests for the serial grid. WebSocket updates are deferred.

- When a numbered reservation returns `409 Conflict`, the client reloads the grid from the API.
- While waiting for a serial to become available, the player can click **Refresh** to reload the grid.

## Users

- **Login.** Seed player and admin accounts for the demo. The server verifies credentials and starts a session.
- **Roles.** Players reserve, buy, and gift items. Admins create offers, set limits, and view stock, orders, and webhook history. The server enforces role permissions and purchase ownership.
- **My purchases.** A player sees their purchased cards, quantities or serial numbers, purchase times, and statuses. A confirmed purchase has a receipt with a QR code that encodes an unguessable receipt ID.
- **Gifts.** The buyer specifies a recipient ID, and the recipient's limit applies from the reservation step. Once payment is confirmed, the gift appears in the recipient's purchases. Mock delivery sends an expiring, single-use claim link. The server checks that the signed-in player is the intended recipient before consuming the link and showing the gift and receipt QR. The receipt stays available in My purchases.
