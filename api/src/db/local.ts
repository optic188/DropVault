import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';

const root = fileURLToPath(new URL('../../../', import.meta.url));
const config = z.object({
  DROPVAULT_DB_PORT: z.coerce.number().int().min(1).max(65535).default(55433),
  DROPVAULT_DATA_DIR: z.string().min(1).default('.dropvault'),
});

export async function startLocalPostgres() {
  const { default: EmbeddedPostgres } = await import('embedded-postgres');
  const { DROPVAULT_DB_PORT: port, DROPVAULT_DATA_DIR: dataDir } = config.parse(process.env);
  const stateDir = resolve(root, dataDir);
  const passwordFile = join(stateDir, 'db-password');
  const databaseDir = join(stateDir, 'postgres');

  await mkdir(stateDir, { recursive: true, mode: 0o700 });
  if (!existsSync(passwordFile)) {
    await writeFile(passwordFile, randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  }
  const password = (await readFile(passwordFile, 'utf8')).trim();
  const user = 'dropvault';
  const postgres = new EmbeddedPostgres({
    databaseDir,
    port,
    user,
    password,
    authMethod: 'scram-sha-256',
    autoRehydrateSymlinks: true,
    postgresFlags: ['-h', '127.0.0.1', '-c', 'unix_socket_directories='],
  });

  if (!existsSync(join(databaseDir, 'PG_VERSION'))) await postgres.initialise();
  try {
    await postgres.start();
  } catch (error) {
    throw new Error('Could not start local PostgreSQL.', { cause: error });
  }

  const url = new URL(`postgresql://${user}@127.0.0.1:${port}/postgres`);
  url.password = password;
  return { connectionString: url.href, stop: () => postgres.stop() };
}
