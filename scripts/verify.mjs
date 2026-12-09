import { spawn } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { checkReadiness } from './verify.health.mjs';
import { formatProof, inspectResults, inspectSelection, PROOF_IDS } from './verify.report.mjs';

const root = fileURLToPath(new URL('../', import.meta.url));
const require = createRequire(new URL('../package.json', import.meta.url));

async function main() {
  let health;
  try {
    health = await checkReadiness(process.env);
  } catch (error) {
    console.error(`Demo stack readiness failed: ${error.message}`);
    notRun('running stack configuration is invalid');
    return 1;
  }
  console.log('RUN-02 demo stack readiness (health only):');
  for (const service of health) {
    console.log(`${service.name} ${service.ok ? 'READY' : 'UNAVAILABLE'} ${service.url}${service.reason ? ` (${service.reason})` : ''}`);
  }
  if (health.some(service => !service.ok)) {
    notRun('running API and mock provider must both be ready');
    return 1;
  }

  let temporary;
  let executed = false;
  try {
    temporary = await mkdtemp(join(tmpdir(), 'dropvault-verify-'));
    const output = join(temporary, 'artifacts');
    const listPath = join(temporary, 'selection.json');
    const common = ['test', '--project=api', '--grep', '@dropvault-proof', '--workers=1', '--trace=off',
      '--no-deps', '--forbid-only', '--retries=0', '--repeat-each=1', '--max-failures=0', '--output', output];

    const listExit = await runPlaywright([...common, '--list', '--reporter=json'], listPath);
    const listReport = await readReport(listPath);
    const selection = inspectSelection(listReport);
    if (listExit !== 0 || !selection.ok) {
      for (const error of listReport.errors ?? []) console.error(error.message ?? error.value ?? JSON.stringify(error));
      for (const issue of selection.issues) console.error(`Selection: ${issue}`);
      if (listExit !== 0) console.error(`Playwright selection exited with code ${listExit}.`);
      notRun('proof selection was not exactly PF-01 through PF-04');
      return 1;
    }

    const reportRoot = typeof listReport.config?.rootDir === 'string' ? resolve(root, listReport.config.rootDir) : root;
    const locations = PROOF_IDS.map(id => testLocation(selection.selected.get(id), reportRoot));
    const resultPath = join(temporary, 'results.json');
    console.log('RUN-02 executing four HTTP proofs on isolated standard API and mock-provider processes:');
    executed = true;
    const resultExit = await runPlaywright([...common, '--reporter=line,json', ...locations], resultPath, true);
    const report = await readReport(resultPath);
    const result = await inspectResults(report);
    const after = inspectSelection(report);
    for (const proof of result.proofs) {
      const expected = selection.selected.get(proof.id);
      const actual = after.selected.get(proof.id);
      if (actual && expected?.specId !== actual.specId) {
        proof.status = 'FAIL';
        proof.reason = 'proof changed after selection';
      }
      console.log(formatProof(proof));
    }
    for (const issue of result.issues) console.error(`Results: ${issue}`);
    if (resultExit !== 0 || !result.ok || result.proofs.some(proof => proof.status !== 'PASS')) {
      console.error(`RUN-02 FAIL${resultExit !== 0 ? `: Playwright exited with code ${resultExit}` : ''}`);
      return 1;
    }
    console.log('RUN-02 PASS: all four isolated proofs passed.');
    return 0;
  } catch (error) {
    console.error(`RUN-02 FAIL: ${error instanceof Error ? error.message : String(error)}`);
    if (executed) unknownResults();
    else notRun('could not select or launch proofs');
    return 1;
  } finally {
    if (temporary) await rm(temporary, { recursive: true, force: true });
  }
}

function runPlaywright(args, reportPath, proofRuntime = false) {
  return new Promise((resolveExit, reject) => {
    const env = { ...process.env, PLAYWRIGHT_JSON_OUTPUT_FILE: reportPath };
    if (proofRuntime) env.DROPVAULT_PROOF_RUNTIME = '1';
    const child = spawn(process.execPath, [require.resolve('@playwright/test/cli'), ...args], {
      cwd: root,
      env,
      stdio: 'inherit',
    });
    child.once('error', reject);
    child.once('close', (code, signal) => {
      if (signal) console.error(`Playwright stopped on ${signal}.`);
      resolveExit(code ?? 1);
    });
  });
}

async function readReport(path) {
  return JSON.parse(await readFile(path, 'utf8'));
}

function testLocation(spec, reportRoot) {
  const file = isAbsolute(spec.file) ? spec.file : resolve(reportRoot, spec.file);
  const escaped = file.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return `${escaped}:${spec.line}:${spec.column}`;
}

function notRun(reason) {
  for (const id of PROOF_IDS) console.log(formatProof({ id, status: 'NOT RUN', reason }));
  console.error('RUN-02 FAIL: proofs were not run.');
}

function unknownResults() {
  for (const id of PROOF_IDS) console.log(formatProof({ id, status: 'UNKNOWN', reason: 'could not read Playwright results' }));
}

process.exitCode = await main();
