import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { escapeIdentifier, Pool } from 'pg';
import type { PoolClient, PoolConfig } from 'pg';

export async function startPostgres() {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const directory = await mkdtemp(join(tmpdir(), 'dv-pg-'));
  const user = 'dropvault_test';
  const password = randomBytes(32).toString('hex');
  const port = 5432;
  let output = '';

  // One private socket directory per fixture lets test databases share this port.
  const postgres = new EmbeddedPostgres({
    databaseDir: join(directory, 'data'),
    user,
    password,
    port,
    authMethod: 'scram-sha-256',
    autoRehydrateSymlinks: true,
    postgresFlags: ['-c', 'listen_addresses=', '-k', directory],
    onLog: message => { output += message; },
    onError: message => { output += String(message); },
  });

  try {
    await postgres.initialise();
    await postgres.start();
  } catch (error) {
    await rm(directory, { recursive: true, force: true });
    throw new Error(`Could not start test PostgreSQL.\n${output}`, { cause: error });
  }

  const cluster = createTestPostgres(database => ({ host: directory, port, user, password, database }));
  return {
    ...cluster,
    async close() {
      try {
        await cluster.close();
      } finally {
        try {
          await postgres.stop();
        } finally {
          await rm(directory, { recursive: true, force: true });
        }
      }
    },
  };
}

export function connectTestPostgres(connectionString: string) {
  const serverURL = URL.parse(connectionString);
  if (!serverURL || !['postgres:', 'postgresql:'].includes(serverURL.protocol)) {
    throw new Error('DROPVAULT_TEST_DATABASE_URL must be a PostgreSQL connection URL.');
  }

  return createTestPostgres(database => {
    const url = new URL(serverURL);
    url.pathname = `/${database}`;
    url.searchParams.delete('database');
    url.searchParams.delete('dbname');
    return { connectionString: url.href, connectionTimeoutMillis: 5_000 };
  });
}

function createTestPostgres(configForDatabase: (name: string) => PoolConfig) {
  const maintenance = openPool(configForDatabase('postgres'));
  return {
    ...maintenance,
    async createDatabase() {
      const name = `dropvault_test_${randomBytes(12).toString('hex')}`;
      const identifier = escapeIdentifier(name);
      const database = openPool(configForDatabase(name));
      await maintenance.pool.query(`CREATE DATABASE ${identifier} TEMPLATE template0`);

      return {
        pool: database.pool,
        async close() {
          try {
            await database.close();
          } finally {
            await maintenance.pool.query(`DROP DATABASE ${identifier} WITH (FORCE)`);
          }
        },
      };
    },
  };
}

function openPool(config: PoolConfig) {
  const pool = new Pool(config);
  const clients = new Set<PoolClient>();
  pool.on('connect', client => { clients.add(client); });
  pool.on('remove', client => { clients.delete(client); });

  return {
    pool,
    async close() {
      await pool.end();
      // The pool can finish draining before its PostgreSQL sockets close.
      await Promise.all([...clients].map(client => once(client, 'end')));
    },
  };
}
