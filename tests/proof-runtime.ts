import { fork } from 'node:child_process';
import type { ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { createServer } from 'node:net';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import type { Pool } from 'pg';

type ProofClock = {
  now: () => Date;
  set: (instant: Date) => void | Promise<void>;
  attach: (child: ChildProcess) => Promise<void>;
  detach: (child: ChildProcess) => void;
};

export function createProofClock(): ProofClock {
  let timestamp = Date.UTC(2026, 11, 8, 10);
  let remote: ChildProcess | undefined;
  let sequence = 0;
  return {
    now: () => new Date(timestamp),
    set(instant) {
      const next = instant.getTime();
      if (!Number.isFinite(next)) throw new RangeError('Set the test clock to a valid date.');
      timestamp = next;
      if (remote) return setRemoteClock(remote, ++sequence, next);
    },
    async attach(child) {
      await clockMessage(child, message => message.type === 'dropvault-proof-clock-ready');
      remote = child;
      await setRemoteClock(child, ++sequence, timestamp);
    },
    detach(child) { if (remote === child) remote = undefined; },
  };
}

type ClockMessage = { type?: string; id?: number; timestamp?: number };

function clockMessage(child: ChildProcess, matches: (message: ClockMessage) => boolean, send?: ClockMessage) {
  return new Promise<void>((resolve, reject) => {
    const cleanup = () => {
      clearTimeout(timer);
      child.off('message', onMessage);
      child.off('exit', onExit);
      child.off('error', onError);
    };
    const onMessage = (message: unknown) => {
      if (!message || typeof message !== 'object' || !matches(message as ClockMessage)) return;
      cleanup(); resolve();
    };
    const onExit = () => { cleanup(); reject(new Error('Proof API exited before clock acknowledgement.')); };
    const onError = () => { cleanup(); reject(new Error('Proof API failed before clock acknowledgement.')); };
    const timer = setTimeout(() => { cleanup(); reject(new Error('Proof API clock acknowledgement timed out.')); }, 10_000);
    child.on('message', onMessage);
    child.once('exit', onExit);
    child.once('error', onError);
    if (send) {
      if (!child.connected) { cleanup(); reject(new Error('Proof API clock IPC is closed.')); return; }
      child.send(send, error => { if (error) { cleanup(); reject(error); } });
    }
  });
}

function setRemoteClock(child: ChildProcess, id: number, timestamp: number) {
  return clockMessage(child, message => message.type === 'dropvault-proof-clock-set'
    && message.id === id && message.timestamp === timestamp,
  { type: 'dropvault-proof-clock-set', id, timestamp });
}

async function unusedPort() {
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const { port } = reservation.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  return port;
}

type Service = { child: ChildProcess; url: string; announced: Promise<void>; exited: Promise<void> };

function startService(entrypoint: URL, port: number, env: NodeJS.ProcessEnv, prefix: string, preload?: URL): Service {
  const url = `http://127.0.0.1:${port}`;
  const child = fork(entrypoint, [], {
    env, execArgv: preload ? ['--import', fileURLToPath(preload)] : [], stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
  });
  const exited = new Promise<void>(resolve => {
    child.once('exit', () => resolve());
    child.once('error', () => { if (!child.pid) resolve(); });
  });
  // Keep later IPC/process errors from becoming unhandled EventEmitter errors.
  child.on('error', () => undefined);
  const announced = new Promise<void>((resolve, reject) => {
    let output = '';
    const cleanup = () => {
      clearTimeout(timer);
      child.stdout?.off('data', onData);
      child.stdout?.resume();
      child.off('error', onError);
      child.off('exit', onExit);
    };
    const onData = (chunk: Buffer) => {
      output += chunk.toString();
      if (!output.includes(`${prefix}${url}`)) return;
      cleanup(); resolve();
    };
    const onError = () => { cleanup(); reject(new Error(`Could not spawn ${prefix.trim()}.`)); };
    const onExit = (code: number | null, signal: NodeJS.Signals | null) => {
      cleanup(); reject(new Error(`${prefix.trim()} exited before listening (${signal ?? code}).`));
    };
    const timer = setTimeout(() => { cleanup(); reject(new Error(`${prefix.trim()} readiness timed out.`)); }, 15_000);
    child.stdout?.on('data', onData);
    child.once('error', onError);
    child.once('exit', onExit);
  });
  // Drain stderr, but do not expose credentials or child environment in test output.
  child.stderr?.resume();
  return { child, url, announced, exited };
}

async function healthy(service: Service, path: string, valid: (body: unknown) => boolean) {
  await service.announced;
  if (service.child.exitCode !== null || service.child.signalCode !== null) throw new Error('Proof service exited after listening.');
  const response = await fetch(`${service.url}${path}`, { signal: AbortSignal.timeout(3_000) });
  if (!response.ok || !valid(await response.json())) throw new Error('Proof service health check failed.');
  if (service.child.exitCode !== null || service.child.signalCode !== null) throw new Error('Proof service exited during health check.');
}

async function stopService(service: Service) {
  if (!service.child.pid) { await service.exited; return; }
  if (service.child.exitCode !== null || service.child.signalCode !== null) { await service.exited; return; }
  service.child.kill('SIGTERM');
  if (service.child.connected) {
    try { service.child.disconnect(); } catch { /* The process may have just exited. */ }
  }
  const timer = setTimeout(() => service.child.kill('SIGKILL'), 5_000);
  try { await service.exited; } finally { clearTimeout(timer); }
}

export async function startProofProvider(webhookSecret: string) {
  const port = await unusedPort();
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), NODE_ENV: 'development', WEBHOOK_SECRET: webhookSecret };
  for (const key of ['DATABASE_URL', 'DROPVAULT_TEST_DATABASE_URL', 'DROPVAULT_PROOF_RUNTIME', 'SESSION_SECRET', 'NODE_OPTIONS']) delete env[key];
  const service = startService(new URL('../mock-payment/src/server.ts', import.meta.url), port, env, 'Mock payment provider listening on ');
  try {
    await healthy(service, '/health', body => {
      const value = body as { status?: string; service?: string };
      return value.status === 'ok' && value.service === 'mock-payment';
    });
    console.log(`[proof runtime] mock=${service.url} pid=${service.child.pid}`);
    return { url: service.url, stop: () => stopService(service) };
  } catch (error) { await stopService(service); throw error; }
}

export async function proofDatabaseConnection(pool: Pool) {
  const result = await pool.query<{ name: string }>('SELECT current_database() AS name');
  const database = result.rows[0].name;
  if (!/^dropvault_test_[a-f0-9]{24}$/.test(database)) throw new Error('Proof API requires its own test database.');
  const { connectionString, host, user, password, port } = pool.options;
  let url: URL;
  if (connectionString) url = new URL(connectionString);
  else {
    if (typeof host !== 'string' || typeof user !== 'string' || typeof password !== 'string' || !port) {
      throw new Error('Cannot construct proof database connection.');
    }
    url = new URL('postgresql://localhost');
    url.username = user; url.password = password; url.port = String(port);
    url.pathname = `/${database}`;
    url.searchParams.set('host', host);
  }
  if (decodeURIComponent(url.pathname.slice(1)) !== database) throw new Error('Proof database connection name does not match fixture.');
  return { database, connectionString: url.href };
}

export async function startProofApi(pool: Pool, clock: ProofClock, providerURL: string, webhookSecret: string, ttlSeconds: number) {
  const { database, connectionString } = await proofDatabaseConnection(pool);
  const port = await unusedPort();
  const url = `http://127.0.0.1:${port}`;
  const env: NodeJS.ProcessEnv = { ...process.env, PORT: String(port), NODE_ENV: 'development', DATABASE_URL: connectionString,
    DROPVAULT_SEED_DEMO: '0', SESSION_SECRET: randomBytes(32).toString('base64url'), WEBHOOK_SECRET: webhookSecret,
    DROPVAULT_PROVIDER_URL: providerURL, DROPVAULT_API_PUBLIC_URL: url, DROPVAULT_FRONTEND_URL: url,
    DROPVAULT_RESERVATION_TTL_SECONDS: String(ttlSeconds), DROPVAULT_PROOF_CLOCK_MS: String(clock.now().getTime()) };
  for (const key of ['DROPVAULT_TEST_DATABASE_URL', 'DROPVAULT_PROOF_RUNTIME', 'DROPVAULT_WEB_DIR', 'NODE_OPTIONS']) delete env[key];
  const service = startService(new URL('../api/src/server.ts', import.meta.url), port, env, 'DropVault API: ',
    new URL('./proof-clock-preload.mjs', import.meta.url));
  try {
    await Promise.all([clock.attach(service.child), healthy(service, '/api/health', body => (
      (body as { data?: { status?: string } }).data?.status === 'ok'
    ))]);
    console.log(`[proof runtime] api=${service.url} pid=${service.child.pid} mock=${providerURL} db=${database}`);
    return { url: service.url, async stop() { clock.detach(service.child); await stopService(service); } };
  } catch (error) { clock.detach(service.child); await stopService(service); throw error; }
}
