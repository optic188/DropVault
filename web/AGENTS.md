# DropVault web instructions

Read the relevant page and acceptance cases in [SPEC.md](../SPEC.md#ui-structure) before changing a flow. Follow the [shared API error contract](../SPEC.md#api-error-handling) when handling server failures.

## Structure

```text
web/
├── src/
│   ├── App.tsx              React Router configuration
│   ├── main.tsx             Browser entry point
│   ├── index.css            Tailwind imports and theme tokens
│   ├── api/                 Typed HTTP client and response contracts
│   ├── components/
│   │   ├── shadcn/          Generated primitives
│   │   └── ui/              Themed wrappers used throughout the app
│   ├── lib/                 Shared helpers
│   ├── pages/
│   │   ├── storefront/      Offers, checkout, purchases, and gift claim
│   │   └── admin/           Back office screens
│   └── session/             Session context shared by both areas
└── tests/                   Browser tests and their fixtures
```

The shared sign-in page can live directly under `src/pages/`. Keep page-specific components and hooks next to their page and reusable components in `src/components/`.

## React and TypeScript

- Use strict TypeScript and `import type` for type-only imports. Use PascalCase arrow-function components and `use`-prefixed custom hooks. Define a colocated `<ComponentName>Props` interface for components that receive props.
- Keep rendering pure. Keep state near its owner, lift shared state to the closest common parent, and derive values during rendering. Use effects to synchronize with external systems and follow the recommended React Hooks rules.
- Use the DropVault wrappers from `@/components/ui` in pages and feature components. Import generated shadcn/ui primitives from the wrappers and share theme tokens between Storefront and Back office.

## API and verification

- Use the typed client in `src/api/` for JSON requests, same-origin cookies, and `error.code` handling. In development, use the Vite `/api` proxy. Keep session state in `src/session/` and restore it from `GET /api/session` after reload.
- For a UI behavior change, start with a failing test. Keep Playwright tests with API contract fixtures separate from live-stack cases. Use independent browser contexts for different players and for signed-out gift flows.
- Run `npm run typecheck -w web` and `npm run lint -w web` from the repository root. Run the affected browser cases and use `npm run build -w web` to verify bundling or application entry points.
