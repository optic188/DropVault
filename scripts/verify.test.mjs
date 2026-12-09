import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { access, cp, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { checkReadiness, readPorts } from './verify.health.mjs';
import { formatProof, inspectResults, inspectSelection } from './verify.report.mjs';

const ids = ['PF-01', 'PF-02', 'PF-03', 'PF-04'];

function proof(id, index) {
  return {
    id: `playwright-${index}`,
    title: `${id} @dropvault-proof scenario`,
    tags: ['dropvault-proof'],
    file: `tests/integration/proof-${index}.spec.ts`,
    line: index + 1,
    column: 1,
    tests: [{ projectId: 'api', projectName: 'api', expectedStatus: 'passed', results: [] }],
  };
}

function report(specs) {
  return { suites: [{ title: 'proofs', specs }], errors: [] };
}

function executedProofs() {
  return ids.map((id, index) => {
    const spec = proof(id, index);
    const body = Buffer.from(JSON.stringify({ id, stocks: [{ label: 'actual', available: 2 + index, reserved: 1, sold: 7 }] })).toString('base64');
    Object.assign(spec.tests[0], { status: 'expected', results: [{ status: 'passed', retry: 0,
      attachments: [{ name: 'proof-stock', contentType: 'application/json', body }] }] });
    return spec;
  });
}

test('RUN-02 rejects a selection that omits an entire proof before execution', () => {
  const selection = inspectSelection(report(ids.slice(0, 3).map(proof)));
  assert.equal(selection.ok, false);
  assert.match(selection.issues.join('\n'), /PF-04/);
});

test('RUN-02 accepts exactly the four tagged API cases', () => {
  const selection = inspectSelection(report(ids.map(proof)));
  assert.equal(selection.ok, true);
  assert.deepEqual([...selection.selected.keys()], ids);
});

test('RUN-02 rejects duplicate, unexpected, skipped and expected-failure cases', () => {
  const base = ids.map(proof);
  const duplicate = inspectSelection(report([...base, proof('PF-02', 8)]));
  assert.equal(duplicate.ok, false);
  assert.match(duplicate.issues.join('\n'), /PF-02.*duplicate/i);

  const unexpected = inspectSelection(report([...base, proof('PF-05', 9)]));
  assert.equal(unexpected.ok, false);
  assert.match(unexpected.issues.join('\n'), /unexpected.*PF-05/i);

  for (const status of ['skipped', 'failed']) {
    const changed = ids.map(proof);
    changed[1].tests[0].expectedStatus = status;
    const selection = inspectSelection(report(changed));
    assert.equal(selection.ok, false);
    assert.match(selection.issues.join('\n'), new RegExp(`PF-02.*${status}`));
  }
});

test('RUN-02 rejects a proof skipped during execution even when the selection was complete', async () => {
  const specs = executedProofs();
  Object.assign(specs[2].tests[0], { status: 'skipped', results: [{ status: 'skipped', retry: 0, attachments: [] }] });
  const actual = await inspectResults(report(specs));
  assert.equal(actual.ok, false);
  assert.equal(actual.proofs.find(item => item.id === 'PF-03').status, 'SKIPPED');
});

test('RUN-02 reports the actual stock vectors from all four passed proofs', async () => {
  const actual = await inspectResults(report(executedProofs()));
  assert.equal(actual.ok, true);
  assert.deepEqual(actual.proofs, ids.map((id, index) => ({
    id, status: 'PASS', stocks: [{ label: 'actual', available: 2 + index, reserved: 1, sold: 7 }],
  })));
});

test('RUN-02 summarizes the PF-01 stock readings using the observed endpoints', () => {
  const stocks = [
    { label: 'initial', available: 50, reserved: 0, sold: 0 },
    ...Array.from({ length: 100 }, (_, index) => ({ label: `sample-${index}`, available: 0, reserved: 25, sold: 25 })),
    { label: 'final', available: 0, reserved: 0, sold: 50 },
  ];
  const line = formatProof({ id: 'PF-01', status: 'PASS', stocks });
  assert.match(line, /initial.*available=50 reserved=0 sold=0/);
  assert.match(line, /final.*available=0 reserved=0 sold=50/);
  assert.match(line, /100 intermediate readings checked/);
  assert.doesNotMatch(line, /sample-/);
  assert.equal(stocks.length, 102);
});

test('RUN-02 keeps every labeled vector, including the two stocks of PF-02', async () => {
  const specs = executedProofs();
  const stocks = [
    { label: 'serial race', available: 0, reserved: 0, sold: 1 },
    { label: 'player quota', available: 8, reserved: 0, sold: 2 },
  ];
  specs[1].tests[0].results[0].attachments[0].body = Buffer.from(JSON.stringify({ id: 'PF-02', stocks })).toString('base64');
  const actual = await inspectResults(report(specs));
  assert.deepEqual(actual.proofs[1].stocks, stocks);
  assert.match(formatProof(actual.proofs[1]), /serial race.*available=0.*reserved=0.*sold=1/);
  assert.match(formatProof(actual.proofs[1]), /player quota.*available=8.*reserved=0.*sold=2/);
  assert.equal(formatProof(actual.proofs[1]).split('\n').length, 1);
});

test('RUN-02 rejects failed, retried and not-run proof results', async () => {
  for (const variant of ['failed', 'retry', 'not-run', 'unexpected']) {
    const specs = executedProofs();
    const target = specs[0].tests[0];
    if (variant === 'failed') {
      target.status = 'unexpected';
      target.results[0].status = 'failed';
      target.results[0].error = { message: 'actual assertion failure' };
    } else if (variant === 'retry') target.results[0].retry = 1;
    else if (variant === 'not-run') target.results = [];
    else target.status = 'unexpected';
    const actual = await inspectResults(report(specs));
    assert.equal(actual.ok, false, variant);
    assert.notEqual(actual.proofs[0].status, 'PASS', variant);
    if (variant === 'failed') assert.match(actual.proofs[0].reason, /actual assertion failure/);
  }
});

test('RUN-02 rejects missing, duplicate and invalid proof-stock attachments', async () => {
  for (const variant of ['missing', 'duplicate', 'wrong-id', 'negative', 'malformed']) {
    const specs = executedProofs();
    const attachments = specs[1].tests[0].results[0].attachments;
    if (variant === 'missing') attachments.length = 0;
    if (variant === 'duplicate') attachments.push({ ...attachments[0] });
    if (variant === 'wrong-id') attachments[0].body = Buffer.from(JSON.stringify({ id: 'PF-01', stocks: [{ label: 'actual', available: 1, reserved: 0, sold: 0 }] })).toString('base64');
    if (variant === 'negative') attachments[0].body = Buffer.from(JSON.stringify({ id: 'PF-02', stocks: [{ label: 'actual', available: -1, reserved: 0, sold: 0 }] })).toString('base64');
    if (variant === 'malformed') attachments[0].body = Buffer.from('{').toString('base64');
    const actual = await inspectResults(report(specs));
    assert.equal(actual.ok, false, variant);
    assert.equal(actual.proofs[1].status, 'FAIL', variant);
  }
});

test('RUN-02 reads a proof-stock attachment stored as a file', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'dropvault-verify-test-'));
  try {
    const path = join(directory, 'stock.json');
    await writeFile(path, JSON.stringify({ id: 'PF-04', stocks: [{ label: 'from API', available: 3, reserved: 0, sold: 5 }] }));
    const specs = executedProofs();
    specs[3].tests[0].results[0].attachments = [{ name: 'proof-stock', contentType: 'application/json', path }];
    const actual = await inspectResults(report(specs));
    assert.equal(actual.ok, true);
    assert.deepEqual(actual.proofs[3].stocks, [{ label: 'from API', available: 3, reserved: 0, sold: 5 }]);
  } finally { await rm(directory, { recursive: true, force: true }); }
});

test('RUN-02 checks both configured running-stack health routes', async () => {
  assert.deepEqual(readPorts({}), { api: 3000, provider: 3001 });
  assert.throws(() => readPorts({ DROPVAULT_API_PORT: '70000' }), /DROPVAULT_API_PORT/);
  const visited = [];
  const health = await checkReadiness({ DROPVAULT_API_PORT: '13000', DROPVAULT_PROVIDER_PORT: '13001' }, async url => {
    visited.push(url);
    return url.endsWith('/api/health')
      ? { ok: false, status: 503, json: async () => ({ error: {} }) }
      : { ok: true, status: 200, json: async () => ({ status: 'ok', service: 'mock-payment' }) };
  });
  assert.deepEqual(visited.sort(), ['http://127.0.0.1:13000/api/health', 'http://127.0.0.1:13001/health']);
  assert.equal(health.find(item => item.name === 'API').ok, false);
  assert.equal(health.find(item => item.name === 'Mock provider').ok, true);
});

test('RUN-02 stops before proofs and reports all four when the stack is unavailable', async () => {
  const visited = [];
  const server = createServer((request, response) => {
    visited.push(request.url);
    response.writeHead(503, { 'Content-Type': 'application/json' });
    response.end('{}');
  }).listen(0, '127.0.0.1');
  await once(server, 'listening');
  try {
    const port = String(server.address().port);
    const child = spawn(process.execPath, [fileURLToPath(new URL('./verify.mjs', import.meta.url))], {
      cwd: fileURLToPath(new URL('../', import.meta.url)),
      env: { ...process.env, DROPVAULT_API_PORT: port, DROPVAULT_PROVIDER_PORT: port },
    });
    let output = '';
    child.stdout.on('data', chunk => { output += chunk; });
    child.stderr.on('data', chunk => { output += chunk; });
    const [code] = await once(child, 'close');
    assert.notEqual(code, 0);
    assert.deepEqual(visited.sort(), ['/api/health', '/health']);
    for (const id of ids) assert.match(output, new RegExp(`${id} NOT RUN`));
    assert.match(output, /API.*503/);
    assert.match(output, /Mock provider.*503/);
  } finally {
    server.close();
    await once(server, 'close');
  }
});

test('RUN-02 preflight rejects missing, skipped, duplicate and unexpected proofs before any test mutates state', async () => {
  for (const variant of ['missing', 'skipped', 'duplicate', 'unexpected']) {
    await withStagedVerify(variant, async ({ code, stdout, stderr, marker }) => {
      assert.notEqual(code, 0, variant);
      for (const id of ids) assert.match(stdout, new RegExp(`${id} NOT RUN`));
      const error = { missing: /PF-04.*missing/i, skipped: /PF-04.*skipped/i,
        duplicate: /PF-02.*duplicate/i, unexpected: /unexpected.*PF-05/i }[variant];
      assert.match(stderr, error);
      await assert.rejects(access(marker));
    });
  }
});

test('RUN-02 reports a dynamically skipped proof and retains actual output from the others', async () => {
  await withStagedVerify('runtime-skip', async ({ code, stdout, stderr }) => {
    assert.notEqual(code, 0);
    assert.match(stdout, /PF-01 PASS.*available=11.*reserved=2.*sold=3/);
    assert.match(stdout, /PF-02 PASS/);
    assert.match(stdout, /PF-03 SKIPPED/);
    assert.match(stdout, /PF-04 PASS/);
    assert.match(stdout, /proof-stdout-PF-01/);
    assert.match(stderr, /proof-stderr-PF-01/);
  });
});

test('RUN-02 preserves a real Playwright failure and its observed stock', async () => {
  await withStagedVerify('runtime-fail', async ({ code, stdout, stderr }) => {
    assert.notEqual(code, 0);
    assert.match(stdout, /PF-01 PASS/);
    assert.match(stdout, /PF-02 PASS/);
    assert.match(stdout, /PF-03 FAIL.*available=11 reserved=2 sold=3.*proof-failure-sentinel/);
    assert.match(stdout, /PF-04 PASS/);
    assert.match(stdout + stderr, /proof-failure-sentinel/);
  });
});

test('RUN-02 preserves a Playwright load error and does not start any proof', async () => {
  await withStagedVerify('load-error', async ({ code, stdout, stderr, marker }) => {
    assert.notEqual(code, 0);
    for (const id of ids) assert.match(stdout, new RegExp(`${id} NOT RUN`));
    assert.match(stdout + stderr, /proof-load-sentinel/);
    await assert.rejects(access(marker));
  });
});

for (const inherited of ['0', '1', 'unset']) {
  test(`RUN-02 enables proof runtime only for execution when inherited value is ${inherited}`, async () => {
    await withStagedVerify(`runtime-env-${inherited}`, async ({ code, stdout, stderr, runtimeLog, stage, env }) => {
      assert.equal(code, 0, `proof runtime was not enabled during execution: ${stdout.slice(-2200)} ${stderr.slice(-500)}`);
      for (const id of ids) assert.match(stdout, new RegExp(`${id} PASS`));
      assert.match(stdout, /demo stack readiness/i);
      assert.match(stdout, /HTTP proofs.*isolated.*process/i);
      const observed = (await readFile(runtimeLog, 'utf8')).trim().split('\n');
      assert.equal(observed[0], inherited === 'unset' ? '<unset>' : inherited, 'preflight must retain the inherited environment');
      assert.ok(observed.length > 1 && observed.slice(1).every(value => value === '1'), observed.join(', '));

      const ordinary = spawn(process.execPath, [join(stage, 'node_modules/@playwright/test/cli.js'), 'test',
        '--project=api', '--grep', 'ordinary runtime sentinel', '--workers=1', '--trace=off', '--reporter=line'], { cwd: stage, env });
      let ordinaryOutput = '';
      ordinary.stdout.on('data', chunk => { ordinaryOutput += chunk; });
      ordinary.stderr.on('data', chunk => { ordinaryOutput += chunk; });
      const [ordinaryCode] = await once(ordinary, 'close');
      assert.equal(ordinaryCode, 0, ordinaryOutput);
      assert.match(ordinaryOutput, new RegExp(`ordinary-runtime-${inherited}`));
    });
  });
}

async function withStagedVerify(variant, check) {
  const stage = await mkdtemp(join(tmpdir(), 'dropvault-verify-stage-'));
  const api = healthServer({ data: { status: 'ok' } });
  const provider = healthServer({ status: 'ok', service: 'mock-payment' });
  await Promise.all([once(api, 'listening'), once(provider, 'listening')]);
  try {
    const scripts = join(stage, 'scripts');
    const tests = join(stage, 'tests', 'integration');
    await Promise.all([mkdir(scripts, { recursive: true }), mkdir(tests, { recursive: true })]);
    for (const name of ['verify.mjs', 'verify.report.mjs', 'verify.health.mjs']) {
      await cp(new URL(`./${name}`, import.meta.url), join(scripts, name));
    }
    await symlink(fileURLToPath(new URL('../node_modules', import.meta.url)), join(stage, 'node_modules'), 'dir');
    await writeFile(join(stage, 'package.json'), JSON.stringify({ type: 'module', scripts: { verify: 'node scripts/verify.mjs' } }));
    await writeFile(join(stage, 'playwright.config.mjs'), "import { defineConfig } from '@playwright/test'; export default defineConfig({ testDir: './tests/integration', projects: [{ name: 'api' }] });\n");
    const marker = join(stage, 'executed');
    const runtimeLog = join(stage, 'runtime-observations');
    const runtimeVariant = variant.startsWith('runtime-env-');
    const caseIds = ids.filter(id => variant !== 'missing' || id !== 'PF-04');
    if (variant === 'duplicate') caseIds.push('PF-02');
    if (variant === 'unexpected') caseIds.push('PF-05');
    const cases = caseIds.map((id, index) => {
      const method = variant === 'skipped' && id === 'PF-04' ? 'test.skip' : 'test';
      const skip = variant === 'runtime-skip' && id === 'PF-03' ? 'test.skip();' : '';
      const failure = variant === 'runtime-fail' && id === 'PF-03' ? "throw new Error('proof-failure-sentinel');" : '';
      const runtimeCheck = runtimeVariant ? "if (process.env.DROPVAULT_PROOF_RUNTIME !== '1') throw new Error('proof-runtime-not-1: ' + process.env.DROPVAULT_PROOF_RUNTIME);" : '';
      const body = JSON.stringify(JSON.stringify({ id, stocks: [{ label: 'actual', available: 11, reserved: 2, sold: 3 }] }));
      return `${method}('${id} @dropvault-proof staged case ${index}', async ({}, info) => { ${skip} ${runtimeCheck} writeFileSync(${JSON.stringify(marker)}, '${id}'); console.log('proof-stdout-${id}'); console.error('proof-stderr-${id}'); await info.attach('proof-stock', { contentType: 'application/json', body: ${body} }); ${failure} });`;
    }).join('\n');
    const loadError = variant === 'load-error' ? "throw new Error('proof-load-sentinel');" : '';
    const logRuntime = runtimeVariant ? `appendFileSync(${JSON.stringify(runtimeLog)}, (process.env.DROPVAULT_PROOF_RUNTIME ?? '<unset>') + '\\n');` : '';
    const inheritedRuntime = variant.replace('runtime-env-', '');
    const ordinary = runtimeVariant ? `test('ordinary runtime sentinel', () => { if ((process.env.DROPVAULT_PROOF_RUNTIME ?? 'unset') !== ${JSON.stringify(inheritedRuntime)}) throw new Error('ordinary runtime changed'); console.log('ordinary-runtime-${inheritedRuntime}'); });` : '';
    await writeFile(join(tests, 'proofs.spec.ts'), `import { test } from '@playwright/test'; import { writeFileSync, appendFileSync } from 'node:fs';\n${logRuntime}\n${loadError}\n${cases}\n${ordinary}\n`);
    const env = { ...process.env, DROPVAULT_API_PORT: String(api.address().port), DROPVAULT_PROVIDER_PORT: String(provider.address().port) };
    delete env.DROPVAULT_TEST_DATABASE_URL;
    delete env.DATABASE_URL;
    delete env.DROPVAULT_PROOF_RUNTIME;
    if (runtimeVariant && inheritedRuntime !== 'unset') env.DROPVAULT_PROOF_RUNTIME = inheritedRuntime;
    const child = spawn(process.execPath, [join(scripts, 'verify.mjs')], { cwd: stage, env });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk; });
    child.stderr.on('data', chunk => { stderr += chunk; });
    const [code] = await once(child, 'close');
    await check({ code, stdout, stderr, marker, runtimeLog, stage, env });
  } finally {
    for (const server of [api, provider]) { server.close(); server.closeAllConnections(); }
    await Promise.all([once(api, 'close'), once(provider, 'close')]);
    await rm(stage, { recursive: true, force: true });
  }
}

function healthServer(body) {
  return createServer((_request, response) => {
    response.writeHead(200, { 'Content-Type': 'application/json' });
    response.end(JSON.stringify(body));
  }).listen(0, '127.0.0.1');
}
