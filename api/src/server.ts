import { once } from 'node:events';
import { createServer } from 'node:http';
import { z } from 'zod';
import { createApp } from './app.ts';
import { startLocalPostgres } from './db/local.ts';
import { applyMigrations } from './db/migrate.ts';
import { createPool } from './db/pool.ts';

const port = z.coerce.number().int().min(1).max(65535).default(3000).parse(process.env.PORT);
const databaseUrl = z.url({ protocol: /^postgres(ql)?$/ });
const useLocalDatabase = process.argv.includes('--local-db');
const seedDemo = z.enum(['0', '1']).default(useLocalDatabase ? '1' : '0').parse(process.env.DROPVAULT_SEED_DEMO) === '1';
const local = useLocalDatabase ? await startLocalPostgres() : undefined;
const pool = createPool(local?.connectionString ?? databaseUrl.parse(process.env.DATABASE_URL));
const server = createServer(createApp(pool, process.env.DROPVAULT_WEB_DIR));
const shutdown = () => server.close();

try {
  await applyMigrations(pool, { seedDemo });
  server.listen(port, '127.0.0.1');
  await once(server, 'listening');
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
  console.log(`DropVault API: http://127.0.0.1:${port}/api`);
  await once(server, 'close');
} finally {
  process.off('SIGINT', shutdown);
  process.off('SIGTERM', shutdown);
  try {
    await pool.end();
  } finally {
    await local?.stop();
  }
}
