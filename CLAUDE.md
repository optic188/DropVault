# DropVault development instructions

Read [SPEC.md](SPEC.md) before changing product behaviour. Follow [AGENTS.md](AGENTS.md) and the applicable [API](api/AGENTS.md), [mock provider](mock-payment/AGENTS.md) or [web](web/AGENTS.md) instructions. Consult [ARCHITECTURE.md](ARCHITECTURE.md) and [DECISIONS.md](DECISIONS.md) for boundaries and decisions; treat specification open questions as open.

## Commands

- Use Node.js 24. From the repository root, `npm ci` then `npm run start` build and start the local demo. `npm run dev` uses Vite.
- Run `npm run typecheck`, `npm run typecheck:integration` and `npm run lint` for TypeScript and lint checks.
- `npm run test:integration -- --workers=1 --trace=off` runs the isolated HTTP and browser cases; install Chromium with `npx playwright install chromium` first. `npm run test:infra` and `npm run test:payments` run the corresponding subsets.
- `npm run verify` checks the running demo stack's health, then executes only PF-01–PF-04 over HTTP with isolated standard API and mock-provider processes, per-case databases and a controlled server clock. The [verify skill](.claude/skills/verify-dropvault/SKILL.md) reports each actual result and stock count.
- For Playwright and verify, `DROPVAULT_TEST_DATABASE_URL` may point to an existing PostgreSQL server; its role needs database-creation rights. Each database-backed case creates and drops its own database. `npm run test -w api` starts embedded PostgreSQL instead.
- To avoid replacing an active preview build, use `npm run build -w web -- --outDir <temporary-directory>` for build checks.

## Conventions

- Work one scenario at a time through RED → GREEN → REFACTOR and confirm the failing reason before implementation.
- Use the typed HTTP client and themed DropVault wrappers in UI code. Keep role and ownership enforcement on the server and use the shared API error contract.
- PostgreSQL is authoritative for stock, expiry and limits. Keep availability and recipient quota checks in the reservation transaction; confirm purchases only at the signed-webhook boundary.
- Keep secrets in runtime settings, the mock provider in its own process, and tests isolated with a controllable server clock. Use the [design review skill](.claude/skills/review-dropvault-design/SKILL.md) when a module contract and tests change.
- Preserve real history without squashing; follow the user's directions for commits and publishing. The brief requires authentic Claude Code work and prompt or session records: never invent or relabel them.
