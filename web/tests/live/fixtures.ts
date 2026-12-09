import { mkdtemp, rm } from 'node:fs/promises';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { test as base } from '../../../tests/fixtures.ts';

export const test = base.extend<{}, { viteCacheDir: string }>({
  viteCacheDir: [async ({}, use) => {
    const directory = await mkdtemp(join(tmpdir(), 'dropvault-vite-'));
    try {
      await use(directory);
    } finally {
      await rm(directory, { recursive: true, force: true });
    }
  }, { scope: 'worker' }],

  baseURL: async ({ apiURL, viteCacheDir }, use) => {
    const vite = await createServer({
      root: fileURLToPath(new URL('../../', import.meta.url)),
      cacheDir: viteCacheDir,
      server: {
        host: '127.0.0.1',
        port: 0,
        hmr: false,
        ws: false,
        watch: null,
        proxy: { '/api': apiURL },
      },
    });

    try {
      await vite.listen();
      const { port } = vite.httpServer?.address() as AddressInfo;
      await use(`http://127.0.0.1:${port}`);
    } finally {
      await vite.close();
    }
  },
});

export { expect } from '@playwright/test';
