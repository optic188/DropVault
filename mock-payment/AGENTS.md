# DropVault mock payment instructions

- Read the [Payments module](../SPEC.md#module-3--payments) before changing the provider's fake checkout or webhook delivery.
- Keep `src/server.ts` as the process entry point and `src/app.ts` as the Express application factory. Organize payment-session behavior and webhook delivery by responsibility when those features are implemented.
- Communicate with the store through the agreed HTTP interface. Load signing credentials from runtime configuration and keep them out of source, fixtures, and logs.
- Use strict TypeScript and validate external input at the boundary. Keep payment outcome, signed delivery, and browser redirects separate so live tests can control timing, replays, and event order.
