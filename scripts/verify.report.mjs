import { readFile } from 'node:fs/promises';
import { isAbsolute, resolve } from 'node:path';

export const PROOF_IDS = ['PF-01', 'PF-02', 'PF-03', 'PF-04'];

export function formatProof(proof) {
  const stocks = proof.stocks ?? [];
  const intermediateCount = proof.id === 'PF-01' ? Math.max(0, stocks.length - 2) : 0;
  const displayedStocks = intermediateCount ? [stocks[0], stocks.at(-1)] : stocks;
  const vectors = displayedStocks.map(stock => (
    `${JSON.stringify(stock.label)} available=${stock.available} reserved=${stock.reserved} sold=${stock.sold}`
  )).join('; ') || 'stock unavailable';
  const sampleCount = intermediateCount ? ` | ${intermediateCount} intermediate readings checked` : '';
  const reason = proof.reason ? ` | ${String(proof.reason).replace(/\s+/g, ' ').trim()}` : '';
  return `${proof.id} ${proof.status} | ${vectors}${sampleCount}${reason}`;
}

export async function inspectResults(report) {
  const selection = inspectSelection(report);
  const proofs = [];
  for (const id of PROOF_IDS) {
    const selected = selection.selected.get(id);
    if (!selected) {
      proofs.push({ id, status: 'NOT RUN', reason: 'proof missing from the result' });
      continue;
    }
    if (selection.duplicates.has(id)) {
      proofs.push({ id, status: 'FAIL', reason: 'duplicate proof results' });
      continue;
    }

    const test = selected.test;
    const results = Array.isArray(test.results) ? test.results : [];
    if (test.expectedStatus === 'skipped' || test.status === 'skipped' || results.some(result => result?.status === 'skipped')) {
      proofs.push({ id, status: 'SKIPPED', reason: 'Playwright skipped this proof' });
      continue;
    }
    if (results.length === 0) {
      proofs.push({ id, status: 'NOT RUN', reason: 'no Playwright result' });
      continue;
    }
    if (results.length !== 1 || !results[0] || results[0].retry !== 0) {
      proofs.push({ id, status: 'FAIL', reason: 'multiple results or a retry' });
      continue;
    }
    const [result] = results;
    const attachment = await readStockAttachment(result, id, report?.config?.rootDir);
    if (test.expectedStatus !== 'passed' || test.status !== 'expected' || result.status !== 'passed') {
      proofs.push({ id, status: 'FAIL', reason: failureReason(result, test), ...(attachment.stocks && { stocks: attachment.stocks }) });
    } else if (!attachment.stocks) {
      proofs.push({ id, status: 'FAIL', reason: attachment.reason });
    } else {
      proofs.push({ id, status: 'PASS', stocks: attachment.stocks });
    }
  }
  return { ok: selection.ok && proofs.every(proof => proof.status === 'PASS'), proofs, issues: selection.issues };
}

export function inspectSelection(report) {
  const issues = [];
  const selected = new Map();
  const duplicates = new Set();
  const specs = [];

  if (!Array.isArray(report?.suites)) issues.push('Playwright did not provide a valid suite list.');
  else for (const suite of report.suites) collectSpecs(suite, specs, issues);
  if (Array.isArray(report?.errors) && report.errors.length) issues.push('Playwright reported an error while loading the tests.');

  for (const spec of specs) {
    if (!spec || typeof spec !== 'object') {
      issues.push('Playwright returned an invalid proof spec.');
      continue;
    }
    const matches = typeof spec.title === 'string' ? spec.title.match(/\bPF-\d+\b/g) ?? [] : [];
    if (matches.length !== 1 || !PROOF_IDS.includes(matches[0])) {
      issues.push(`Unexpected proof: ${spec.title ?? '(no title)'}`);
      continue;
    }
    const [id] = matches;
    if (!Array.isArray(spec.tags) || !spec.tags.includes('dropvault-proof')) issues.push(`${id}: missing @dropvault-proof tag.`);
    if (!Array.isArray(spec.tests) || spec.tests.length !== 1) {
      issues.push(`${id}: expected exactly one Playwright test.`);
      continue;
    }
    const [playwrightTest] = spec.tests;
    if (!playwrightTest || typeof playwrightTest !== 'object') {
      issues.push(`${id}: invalid Playwright test.`);
      continue;
    }
    if (playwrightTest.projectId !== 'api' || playwrightTest.projectName !== 'api') issues.push(`${id}: selected outside the api project.`);
    if (playwrightTest.expectedStatus !== 'passed') issues.push(`${id}: expected status is ${playwrightTest.expectedStatus ?? 'unknown'}.`);
    if (selected.has(id)) {
      duplicates.add(id);
      issues.push(`${id}: duplicate proof.`);
      continue;
    }
    if (typeof spec.id !== 'string' || typeof spec.file !== 'string' || !Number.isInteger(spec.line) || spec.line < 1
      || !Number.isInteger(spec.column) || spec.column < 1) issues.push(`${id}: missing Playwright test location.`);
    selected.set(id, { specId: spec.id, title: spec.title, file: spec.file, line: spec.line, column: spec.column, test: playwrightTest });
  }
  for (const id of PROOF_IDS) if (!selected.has(id)) issues.push(`${id}: proof missing.`);
  return { ok: issues.length === 0, issues, selected, duplicates };
}

async function readStockAttachment(result, id, rootDir) {
  const matches = Array.isArray(result.attachments) ? result.attachments.filter(attachment => attachment?.name === 'proof-stock') : [];
  if (matches.length !== 1) return { reason: 'expected exactly one proof-stock attachment' };
  const [attachment] = matches;
  let content;
  try {
    if (typeof attachment.body === 'string') content = Buffer.from(attachment.body, 'base64').toString('utf8');
    else if (typeof attachment.path === 'string') content = await readFile(isAbsolute(attachment.path)
      ? attachment.path : resolve(rootDir ?? process.cwd(), attachment.path), 'utf8');
    else return { reason: 'proof-stock attachment has no body or path' };
    const payload = JSON.parse(content);
    if (!payload || payload.id !== id || !Array.isArray(payload.stocks) || payload.stocks.length === 0
      || !payload.stocks.every(isStock)) return { reason: 'invalid proof-stock ID or stock vector' };
    return { stocks: payload.stocks.map(({ label, available, reserved, sold }) => ({ label, available, reserved, sold })) };
  } catch {
    return { reason: 'could not read proof-stock JSON' };
  }
}

function isStock(stock) {
  return stock && typeof stock === 'object' && typeof stock.label === 'string' && stock.label.trim().length > 0
    && [stock.available, stock.reserved, stock.sold].every(value => Number.isSafeInteger(value) && value >= 0);
}

function failureReason(result, test) {
  const error = result.error?.message ?? result.errors?.find(item => typeof item.message === 'string')?.message;
  return typeof error === 'string' && error.trim() ? error.trim() : `Playwright status ${result.status ?? test.status ?? 'unknown'}`;
}

function collectSpecs(suite, specs, issues) {
  if (!suite || typeof suite !== 'object') {
    issues.push('Playwright returned an invalid suite.');
    return;
  }
  if (suite.specs !== undefined && !Array.isArray(suite.specs)) issues.push('Playwright returned an invalid spec list.');
  else if (suite.specs) specs.push(...suite.specs);
  if (suite.suites !== undefined && !Array.isArray(suite.suites)) issues.push('Playwright returned an invalid nested suite list.');
  else if (suite.suites) for (const child of suite.suites) collectSpecs(child, specs, issues);
}
