import { spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const dev = process.argv.includes('--dev');
const apiPort = readPort('DROPVAULT_API_PORT', 3000);
const providerPort = readPort('DROPVAULT_PROVIDER_PORT', 3001);
const webPort = readPort('DROPVAULT_WEB_PORT', 5173);
const apiUrl = `http://127.0.0.1:${apiPort}`;
const providerUrl = `http://127.0.0.1:${providerPort}`;
const webUrl = dev ? `http://127.0.0.1:${webPort}` : apiUrl;
const webhookSecret = process.env.WEBHOOK_SECRET ?? randomBytes(32).toString('base64url');
if (webhookSecret.length < 32) throw new Error('WEBHOOK_SECRET must contain at least 32 characters.');

const shutdown = new AbortController();
const stopped = new Promise((resolve) => shutdown.signal.addEventListener('abort', resolve, { once: true }));
const requestShutdown = () => shutdown.abort();
const processes = [];

process.on('SIGINT', requestShutdown);
process.on('SIGTERM', requestShutdown);

try {
  const watch = dev ? ['--watch'] : [];
  const localDatabase = process.env.DATABASE_URL ? [] : ['--local-db'];
  launch('API', 'api', [...watch, 'src/server.ts', ...localDatabase], {
    PORT: String(apiPort),
    DROPVAULT_WEB_DIR: dev ? '' : join(root, 'web', 'dist'),
    DROPVAULT_PROVIDER_URL: providerUrl,
    DROPVAULT_API_PUBLIC_URL: apiUrl,
    DROPVAULT_FRONTEND_URL: webUrl,
    WEBHOOK_SECRET: webhookSecret,
  });
  launch('Mock payment provider', 'mock-payment', [...watch, 'src/server.ts'], {
    PORT: String(providerPort),
    WEBHOOK_SECRET: webhookSecret,
  });

  if (dev) {
    const resolveFromWeb = createRequire(new URL('../web/package.json', import.meta.url)).resolve;
    const vite = join(dirname(resolveFromWeb('vite/package.json')), 'bin', 'vite.js');
    launch('Vite', 'web', [vite, '--port', String(webPort)], { DROPVAULT_API_URL: apiUrl });
  }

  await Promise.all([
    waitUntilReady(`${apiUrl}/api/health`),
    waitUntilReady(`${providerUrl}/health`),
    waitUntilReady(webUrl),
  ]);

  console.log(`DropVault ready at ${webUrl}`);
  await stopped;
} catch (error) {
  if (!shutdown.signal.aborted) {
    console.error(error.message);
    process.exitCode = 1;
  }
} finally {
  shutdown.abort();
  for (const { child } of processes) child.kill('SIGTERM');
  await Promise.all(processes.map(({ closed }) => closed));
  process.off('SIGINT', requestShutdown);
  process.off('SIGTERM', requestShutdown);
}

function readPort(name, fallback) {
  const value = Number(process.env[name] ?? fallback);
  if (!Number.isInteger(value) || value < 1 || value > 65535) {
    throw new Error(`${name} must be an integer between 1 and 65535.`);
  }
  return value;
}

function launch(name, workspace, args, env) {
  const childEnv = { ...process.env, ...env };
  if (workspace !== 'api') {
    delete childEnv.DATABASE_URL;
    delete childEnv.SESSION_SECRET;
  }
  if (workspace === 'web') delete childEnv.WEBHOOK_SECRET;

  const child = spawn(process.execPath, args, {
    cwd: join(root, workspace),
    env: childEnv,
    detached: true,
    stdio: 'inherit',
  });

  const closed = new Promise((resolve) => {
    child.once('error', (error) => {
      console.error(`Could not start ${name}: ${error.message}`);
      process.exitCode = 1;
      shutdown.abort();
    });
    child.once('close', (code, signal) => {
      if (!shutdown.signal.aborted) {
        console.error(`${name} stopped unexpectedly (${signal ?? code}).`);
        process.exitCode = 1;
        shutdown.abort();
      }
      resolve();
    });
  });

  processes.push({ child, closed });
}

async function waitUntilReady(url) {
  const deadline = AbortSignal.timeout(45_000);
  const signal = AbortSignal.any([shutdown.signal, deadline]);

  while (!signal.aborted) {
    try {
      const response = await fetch(url, { signal: AbortSignal.any([signal, AbortSignal.timeout(1_000)]) });
      await response.body?.cancel();
      if (response.ok) return;
    } catch (error) {
      if (!(error instanceof TypeError || error.name === 'TimeoutError' || error.name === 'AbortError')) {
        throw error;
      }
    }
    await delay(150, undefined, { signal }).catch((error) => {
      if (!signal.aborted) throw error;
    });
  }

  if (deadline.aborted) throw new Error(`Timed out waiting for ${url}`);
  signal.throwIfAborted();
}
