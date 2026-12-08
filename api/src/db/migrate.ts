import { readdir, readFile } from 'node:fs/promises';
import type { Pool } from 'pg';
import { inTransaction } from './transaction.ts';

const directory = new URL('../../migrations/', import.meta.url);

export async function applyMigrations(pool: Pool, { seedDemo = false } = {}): Promise<void> {
  const files: string[] = [];
  for (const prefix of seedDemo ? ['', 'demo/'] : ['']) {
    const names = await readdir(new URL(prefix, directory));
    files.push(...names.filter(name => name.endsWith('.sql')).sort().map(name => prefix + name));
  }

  await inTransaction(pool, async client => {
    await client.query("SELECT pg_advisory_xact_lock(hashtext('dropvault:schema'))");
    await client.query('CREATE TABLE IF NOT EXISTS schema_changes (name text PRIMARY KEY)');
    const { rows } = await client.query<{ name: string }>('SELECT name FROM schema_changes');
    const applied = new Set(rows.map(row => row.name));

    for (const file of files) {
      if (applied.has(file)) continue;
      await client.query(await readFile(new URL(file, directory), 'utf8'));
      await client.query('INSERT INTO schema_changes (name) VALUES ($1)', [file]);
    }
  });
}
