import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';
import { test as base } from '../../../tests/fixtures.ts';

export const test = base.extend({
  baseURL: async ({ apiURL }, use, testInfo) => {
    const vite = await createServer({
      root: fileURLToPath(new URL('../../', import.meta.url)),
      cacheDir: testInfo.outputPath('vite-cache'),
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
