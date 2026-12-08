import { fork } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import type { RequestListener } from 'node:http';
import type { AddressInfo } from 'node:net';
import { test as base } from '@playwright/test';
import { createApp as createApiApp } from '../api/src/app.ts';
import { applyMigrations } from '../api/src/db/migrate.ts';
import type { startPostgres } from '../api/tests/postgres-fixture.ts';

type IntegrationFixtures = {
  database: Awaited<ReturnType<typeof startPostgres>>['pool'];
  apiURL: string;
  providerURL: string;
  serverClock: {
    now: () => Date;
    set: (instant: Date) => void;
  };
};

export const test = base.extend<IntegrationFixtures>({
  database: [async ({}, use) => {
    const { startPostgres } = await import('../api/tests/postgres-fixture.ts');
    const postgres = await startPostgres();
    try {
      await applyMigrations(postgres.pool);
      await use(postgres.pool);
    } finally {
      await postgres.close();
    }
  }, { timeout: 60_000 }],

  apiURL: async ({ database }, use) => {
    await serve(createApiApp(database), use);
  },

  baseURL: async ({ apiURL }, use) => {
    await use(apiURL);
  },

  providerURL: async ({}, use) => {
    const child = fork(new URL('./provider-process.ts', import.meta.url), { execArgv: [] });
    const exited = once(child, 'exit');

    try {
      const [url] = await Promise.race([
        once(child, 'message') as Promise<[string]>,
        exited.then(([code, signal]) => {
          throw new Error(`Mock payment provider exited before readiness (${signal ?? code}).`);
        }),
      ]);
      await use(url);
    } finally {
      if (child.connected) child.disconnect();
      await exited;
    }
  },

  serverClock: async ({}, use) => {
    let timestamp = Date.UTC(2026, 11, 8, 10);
    await use({
      now: () => new Date(timestamp),
      set: instant => {
        const nextTimestamp = instant.getTime();
        if (!Number.isFinite(nextTimestamp)) throw new RangeError('Set the test clock to a valid date.');
        timestamp = nextTimestamp;
      },
    });
  },
});

export { expect } from '@playwright/test';

async function serve(app: RequestListener, use: (url: string) => Promise<void>): Promise<void> {
  const server = createServer(app);
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');

  try {
    const { port } = server.address() as AddressInfo;
    await use(`http://127.0.0.1:${port}`);
  } finally {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  }
}
