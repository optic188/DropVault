import { defineConfig } from '@playwright/test';

export default defineConfig({
  tsconfig: './tests/tsconfig.json',
  testMatch: '**/*.spec.ts',
  forbidOnly: Boolean(process.env.CI),
  reporter: [['list'], ['html', { open: 'never' }]],
  use: { trace: 'retain-on-failure' },
  projects: [
    { name: 'infrastructure', testDir: './tests/infrastructure' },
    { name: 'api', testDir: './tests/integration' },
    { name: 'browser', testDir: './web/tests/live', use: { browserName: 'chromium' } },
  ],
});
