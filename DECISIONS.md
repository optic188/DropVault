# DropVault decisions

The local demo uses PostgreSQL, an Express API, mock payments, and a local gift inbox.

## DEC-01 — Inventory representation

**Options.** A mutable counter, one row per unit, a reservation ledger, or a mixture.

**Choice.** A pooled card stores its configured quantity and derives available, reserved, and sold counts from reservation items and their active or confirmed reservations. A numbered card has one `stock_serials` row per serial and a claim row for each selection. A confirmed claim remains occupied; elapsed unpaid claims can be released. Historical reservations and item prices remain available for orders.

**Trade-off.** The ledger makes allocations and sales auditable and avoids a row for every pooled unit, but aggregations grow with history. Numbered rows and their unique occupied-claim index protect individual serials at the cost of more storage and writes.

## DEC-02 — Concurrency and purchase limits

**Options.** PostgreSQL row locks, conditional counters, optimistic versions, Redis scripts, a queue, or a combination.

**Choice.** A reservation transaction locks the offer row with `SELECT ... FOR UPDATE`, samples server time after acquiring the lock, and checks the sale window, all selected cards, and the beneficiary's combined active and confirmed quantity before inserting the entire reservation. One reservation may contain several cards, but they must belong to one offer. The beneficiary is the recipient for a gift and the buyer otherwise. Payment confirmation and expiry use the same offer-lock ordering; a partial unique index independently prevents two unreleased claims for the same serial.

**Trade-off.** One lock coordinates stock and quota across all cards of an offer, keeping the rule understandable and making a failed multi-card request atomic. It serializes competing writes for a hot offer and requires every writer to follow the same locking protocol; more API instances do not remove that bottleneck.

## DEC-03 — Reservation state and expiry

**Options.** A TTL store, lazy expiry, a scheduled sweeper, or a delayed queue.

**Choice.** PostgreSQL stores the reservation, fixed `expiresAt`, and status. The server assigns the configurable lifetime once, defaulting to seven minutes; checkout does not renew it. Reads and reservation checks exclude unpaid holds when `expiresAt <= now`. A one-second scheduled loop also marks elapsed holds expired, releases numbered claims transactionally under the offer lock, and publishes updated availability. A subsequent reservation can release stale numbered claims in its own transaction. Confirmed units remain sold.

**Trade-off.** Deadline-aware reads make units available at the boundary without depending on the sweeper's tick, and the loop provides progress without traffic. The loop can lag and its scan and writes cost database capacity; it is not a durable delayed-job queue.

## DEC-04 — Webhook idempotency and ordering

**Options.** Trust browser return, apply every callback independently, or authenticate callbacks and persist idempotent state transitions.

**Choice.** The separate mock provider delivers HMAC-SHA-256 signed webhooks over HTTP. The API verifies the signature against the raw bytes before parsing or writing, then records each unique `eventId`. A timely `succeeded` atomically confirms the reservation and checkout and creates one order and receipt. `failed` keeps an unexpired hold and its original deadline; a subsequent timely success can confirm it. A failure after confirmation does not undo the order. The database enforces one order per reservation, while checkout keys are scoped to a buyer and mapped to a stable checkout. Provider session creation uses that checkout ID and runs outside the database transaction.

The deadline decision uses API server time sampled **after** acquiring the relevant offer, reservation, and checkout locks. A success processed before `expiresAt` can confirm an active hold even if its offer's sale window has since closed; at `expiresAt` or later it is late. A webhook that reached the server earlier but waited behind locks can therefore be treated as late. The browser redirect alone never confirms payment.

**Trade-off.** Durable event deduplication and a single transaction make replay and out-of-order transitions tractable, but processing latency and lock wait affect the deadline outcome. There is no distributed transaction with a provider. Mock sessions, deliveries, and refunds live in that mock process's memory and disappear when it restarts.

## DEC-05 — Success after expiry and resale

**Options.** Reclaim the unit from its new buyer, oversell, or keep the new sale and return the late payment.

**Choice.** A success processed at or after the original deadline produces no order for that expired hold. In the brief's case, a success processed 30 seconds after expiry cannot displace the player who bought the last unit. The API records a pending full refund, keeps that later buyer's confirmed sale, and calls the mock refund endpoint with the stable provider payment ID. The checkout reports expired with its refund status; repeating the event can retry an unresolved refund. The mock makes repeated refund requests for that payment return the same refund result while it remains running.

**Trade-off.** This avoids taking a sold unit away from its owner, but the original player does not receive the item. Provider HTTP is outside the database transaction; an ambiguous response leaves a pending refund. There is no autonomous durable refund retry worker in this demo: replay can trigger recovery, and a production integration needs durable retries, reconciliation, and provider-side idempotency across restarts. No real refund is made by the mock.

## DEC-06 — Cache candidates and invalidation

**Options.** Cache whole catalog responses, cache only slow-changing metadata, or read the database directly.

**Choice.** The current catalog and inventory paths use live PostgreSQL reads; catalog and stock-card GETs, checkout-status GET, and purchase-list GET use `Cache-Control: no-store`. The SSE stream uses `no-cache, no-transform`. The API has process-local coordination maps, not a shared inventory cache. As a future optimization, split static metadata from the live response and cache keys such as `catalog:v1:offer:<offerId>` and `catalog:v1:game:<gameId>` for at most 60 seconds. Invalidate affected offer/game keys and any catalog index after committed operator changes; a transactional outbox or versioned keys would make invalidation recoverable. The current API has no such cache or invalidation mechanism.

**Trade-off.** Direct reads avoid serving stale state but put aggregation and catalog traffic on PostgreSQL. Metadata caching adds complexity and can be stale during failed invalidation. Never use cached availability, serial ownership, beneficiary quota, checkout/payment status, or a cached sale state as authority for a reservation or payment. Sale-window eligibility must still be checked in the database transaction. Any future CDN behavior for API responses must disable caching explicitly: a positive CloudFront minimum TTL can override `no-store` ([AWS CloudFront cache expiration](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html)).

## DEC-07 — Data stores and guarantees

**Options.** One transactional database, a separate cache/TTL store for holds, or several independently authoritative services.

**Choice.** One PostgreSQL database is authoritative for offers, holds, purchases, receipts, idempotency keys, webhook history, and refund status. Transactions run at `READ COMMITTED`; offer-row locks coordinate stock and limits rather than relying on serializable isolation. Primary, foreign-key, check, and partial unique constraints protect relationships, occupied serials, in-progress checkouts, and one order per reservation. A confirmed order, its receipt, and an eligible gift claim are persisted in the webhook transaction. The mock is a separate HTTP process, not a source of durable application truth.

**Trade-off.** The consistency boundary is straightforward to test, but the demo has one database writer and a per-offer hotspot. Database commits cannot make an external HTTP effect atomic. Multi-process coordination for SSE and in-flight provider calls is not implemented, and mock state is not durable.

## Written KPIs

### KPI-01 — Latency targets

These are **targets, not measured results**. Measure complete HTTP request-to-response time from a nearby client, including authentication and database work, and record hardware, runtime, warm-up, concurrency, dataset, errors, and percentiles.

- Catalog: p95 at most **300 ms** for `GET /api/offers`, with about 150 offers and 100 requests/second sustained for five minutes after warm-up.
- Reserve: p95 at most **500 ms** for `POST /api/reservations`, measured separately for successful `201` and expected `409` outcomes across at least 20 isolated trials of 500 concurrent one-unit attempts by at least 50 distinct authenticated players against 50 units. Exclude checkout/provider time; do not hide timeouts or unexpected errors.

Catalog aggregation, session reads, database load, and network delay threaten the first target. The offer-row lock, stock and quota queries, database connection queue, and burst size threaten the second. These targets do not establish capacity for the 300,000-player scenario below; no latency benchmark is claimed here.

### KPI-02 — Security

Implemented controls include server-side session and role checks, purchase and gift ownership checks, salted scrypt password hashes, signed expiring `HttpOnly`/`SameSite=Lax` session cookies, parameterized SQL and Zod validation, and raw-body webhook signature verification with a timing-safe comparison. The `Secure` cookie flag is enabled in production mode. Receipt IDs are random UUIDs. Gift claims use a 32-byte random token, a stored SHA-256 digest, a 24-hour deadline, and an atomic owner-only single-use claim. The local mock inbox also stores the original token to deliver the link; restrict that data. Signing secrets are runtime configuration or generated at startup; demo credentials are public test data.

Before production, require TLS, protect or remove mock control endpoints, add per-account/IP rate limits and bot protection, explicit CSRF/origin protection, session revocation and key rotation, stronger request-size/input limits, secret management, encrypted and access-controlled sensitive data, audit logging with token redaction, and abuse/failure monitoring. Replace the mock with a provider integration, durable refund retries, and reconciliation. These are follow-ups, not implemented guarantees.

### KPI-03 — 300,000 arrivals in 10 seconds, 10,000 units

One catalog request per player averages 30,000 requests per second before assets, authentication, retries, or stock updates. I expect the current PostgreSQL connection pool and CPU to saturate first as catalog and session reads arrive together. On the reservation path, the single offer-row lock serializes contenders for the 10,000 units. Long-lived SSE connections also consume memory and sockets. A burst test would measure connection queue depth, query latency, and offer-lock wait to check this prediction.

For a production design, serve versioned static assets through S3 and [CloudFront](https://docs.aws.amazon.com/AmazonCloudFront/latest/DeveloperGuide/Expiration.html); protect the edge with [AWS WAF](https://docs.aws.amazon.com/waf/latest/developerguide/waf-rule-statement-type-rate-based-caveats.html), remembering that its rate rules are approximate and may react after the initial burst. Run pre-warmed API containers on [ECS/Fargate](https://docs.aws.amazon.com/AmazonECS/latest/developerguide/AWS_Fargate.html) behind an Application Load Balancer. Add a bounded, observable waiting room/admission service so only a controlled number of contenders reach the transactional reservation path; define fairness, retries, and timeout policy before relying on it. Autoscaling alone is not an instantaneous admission mechanism.

Keep authoritative stock and quota writes on a PostgreSQL writer, with [RDS Multi-AZ](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/Concepts.MultiAZSingleStandby.html) for failover and [RDS Proxy](https://docs.aws.amazon.com/AmazonRDS/latest/UserGuide/rds-proxy.html) for connection management. Neither removes the hot-row lock; the single-standby Multi-AZ option is not a read-scaling solution. A shared ElastiCache layer could cache the separated metadata above, while stock and purchase decisions still reach the authoritative transaction. For durable asynchronous work, an outbox and SQS can buffer after a verified event is durably recorded; [SQS standard delivery](https://docs.aws.amazon.com/AWSSimpleQueueService/latest/SQSDeveloperGuide/standard-queues.html) can duplicate and reorder messages, so consumers still need idempotency and explicit transitions. Replace the local mock with a real provider and distribute stock events through a shared bus.

Pre-warmed compute, CDN/WAF requests, database replication and I/O, proxy/cache capacity, queue operations, telemetry, and cross-AZ traffic all add cost. Capacity-test the actual request mix, lock waits, queue age, failure recovery, and cost before a drop; the proposed AWS architecture is not deployed or proven by the demo.

### KPI-04 — Webhook persistence

Target: at least **99.9%** of unique, signature-valid payment events for known checkouts commit an outcome within **2 seconds** of reaching the API over a rolling 24-hour window. Instrument an ingress-to-commit trace including lock wait and report the fraction, failures, and oldest pending refund separately. The current event timestamp is sampled after locks and is not sufficient by itself to measure ingress-to-commit latency; this KPI is not yet instrumented or measured.

## Operator capability proposal

Add an exception queue for late payments and pending or failed refunds, including checkout, amount, age, last attempt, and a safe idempotent retry/reconciliation action. Some of those fields and the queue/action are not currently exposed or persisted, so this is a proposal, not an implemented back-office feature. The existing admin orders view covers confirmed orders and associated webhook history.

## AI workflow and evidence

Codex in the desktop app was used for development, including delegated subagents, test-first implementation, and independent review of their diffs and checks. One concrete defect found in this workflow was demo seed timing: PostgreSQL's transaction-start timestamp could precede a migration-lock wait, and sub-millisecond values could not be represented exactly by JavaScript `Date`. The CAT-04/RUN-03 HTTP tests exposed the mismatch; the seed now samples statement time after the lock and truncates it to milliseconds. The tests also check that reapplying migrations preserves existing windows.

The development record covers Codex work. The installed Claude Code CLI reported `loggedIn: false`. Evidence of Claude Code as the primary tool, a documented correction to its work, and verbatim prompts or exported Claude Code sessions remain open requirements for submission.
