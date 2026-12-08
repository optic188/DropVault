# DropVault development instructions

Read [SPEC.md](SPEC.md) before changing a product flow or HTTP contract. Follow [AGENTS.md](AGENTS.md) and the instructions in [api/](api/AGENTS.md), [mock-payment/](mock-payment/AGENTS.md), and [web/](web/AGENTS.md) for the areas you change. See [README.md](README.md#local-setup) for working launch and check commands.

- Start behavior changes with a failing test that exercises the relevant endpoint or UI flow. Confirm the failure reason, implement the behavior, and run the relevant type checks, lint, and tests.
- Keep PostgreSQL as the authority for stock, expiry, and player quota. Check availability and quota within the reservation transaction. Preserve the signed-webhook confirmation boundary.
- Keep the mock provider in its own process. Live payment tests should send real HTTP deliveries across the provider/API boundary. Use isolated fixtures and controlled time for concurrency and expiry scenarios.
- Apply the shared [API error contract](SPEC.md#api-error-handling). When a contract changes, update the spec, client, validators, fixtures, and tests together.
- Use the [design review skill](.claude/skills/review-dropvault-design/SKILL.md) to compare a module's changed contract and tests. The [verify skill](.claude/skills/verify-dropvault/SKILL.md) targets the four proof tests against a running stack once they are implemented.
