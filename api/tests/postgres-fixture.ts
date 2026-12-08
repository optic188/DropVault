import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import EmbeddedPostgres from 'embedded-postgres';
import { Pool } from 'pg';
import type { PoolClient } from 'pg';

export async function startPostgres() {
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

  const pool = new Pool({ host: directory, port, user, password, database: 'postgres' });
  const clients = new Set<PoolClient>();
  pool.on('connect', client => { clients.add(client); });
  pool.on('remove', client => { clients.delete(client); });

  return {
    pool,
    async close() {
      try {
        await pool.end();
        // The pool can finish draining before its PostgreSQL sockets close.
        await Promise.all([...clients].map(client => once(client, 'end')));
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
