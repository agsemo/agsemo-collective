import { createHash } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, readFile, writeFile } from 'node:fs/promises';
import { promisify } from 'node:util';
import { join, resolve } from 'node:path';
import { isDeepStrictEqual } from 'node:util';
import { adaptAutonomousReport, isAutonomousReport, type ConsoleReport } from '../web/report.ts';
import { parseFlatProcedure } from '../src/flat-procedure.mts';
import { isRecord } from '../src/wire.mts';
import { runScenario } from '../src/scenario.mts';

const execFileAsync = promisify(execFile);
const BASE_FILES = [
  ['web/index.html', 'index.html'],
  ['web/style.css', 'style.css'],
  ['web/social-preview.png', 'social-preview.png'],
  ['dist/web/app.js', 'app.js'],
  ['dist/web/report.js', 'report.js'],
  ['dist/web/fixture.js', 'fixture.js'],
] as const;
const REQUIRED_MODE_FILE = ['dist/web/mode.js', 'mode.js'] as const;
const PURCHASE_RUN_PATH = 'examples/telegraph-purchased-run.json';
const PURCHASE_EXPORT_PATH = 'examples/telegraph-purchase.json';

export interface RecordedSourceHashes {
  run_sha256: string;
  purchase_sha256: string;
}

function record(value: unknown, name: string): Record<string, unknown> {
  if (!isRecord(value)) throw new Error(`Invalid recorded purchase evidence: ${name}`);
  return value;
}
function string(value: Record<string, unknown>, key: string, name: string): string {
  const result = value[key];
  if (typeof result !== 'string' || result.length === 0) throw new Error(`Invalid recorded purchase evidence: ${name}.${key}`);
  return result;
}
function sha256Text(value: string): string { return digest(value); }

/** Bind the reviewed provider export to its run and the exact parsed procedure. */
export function validateRecordedPurchase(runValue: unknown, purchaseValue: unknown): ConsoleReport {
  const run = record(runValue, 'run');
  const purchase = record(purchaseValue, 'purchase');
  const transfer = record(run.transfer, 'run.transfer');
  const provider = record(transfer.provider_evidence, 'run.transfer.provider_evidence');
  const capsule = record(transfer.capsule, 'run.transfer.capsule');
  const procedure = record(capsule.procedure, 'run.transfer.capsule.procedure');

  const operationId = string(run, 'operation_id', 'run');
  const jobId = string(run, 'job_id', 'run');
  const requestHash = string(run, 'request_sha256', 'run');
  const answerHash = string(run, 'answer_sha256', 'run');
  const answer = string(purchase, 'answer', 'purchase');
  const parsedAnswer = parseFlatProcedure(answer);
  const observedAnswerHash = sha256Text(answer);
  if (!/^[a-f0-9]{64}$/i.test(requestHash) || observedAnswerHash !== answerHash || observedAnswerHash !== purchase.answer_sha256) {
    throw new Error('Recorded purchase hash mismatch');
  }
  if (purchase.request_hash !== requestHash || provider.request_hash !== requestHash) throw new Error('Recorded purchase request hash mismatch');
  if (purchase.operation_id !== operationId || provider.operation_id !== operationId) throw new Error('Recorded purchase operation mismatch');
  if (purchase.job_id !== jobId || provider.job_id !== jobId) throw new Error('Recorded purchase job mismatch');
  if (!isDeepStrictEqual(parsedAnswer, procedure)) throw new Error('Recorded purchased procedure does not match the executed capsule');
  if (run.schema_version !== 1 || run.purchase_state !== 'delivered' || purchase.state !== 'delivered' || purchase.response_status !== 'complete' ||
      run.outcome !== 'purchased_procedure_used' || run.purchase_attempts !== 1 || run.used_purchased_content !== true) {
    throw new Error('Recorded purchase is not a delivered, used procedure');
  }
  if (run.settlement !== 'unverified' || purchase.settlement !== 'unverified' || run.reported_cost_usd !== null || purchase.reported_cost_usd !== null || purchase.cost_known !== false) {
    throw new Error('Recorded purchase must preserve unknown cost and unverified settlement');
  }
  if (purchase.network_label !== 'testnet' || purchase.network_label_source !== 'operator_supplied' || !Array.isArray(run.labels) || !run.labels.includes('testnet')) {
    throw new Error('Recorded purchase network label mismatch');
  }
  return adaptAutonomousReport(runValue);
}

export async function readReviewedPurchase(root: string): Promise<{ source: unknown; purchase: unknown; report: ConsoleReport; hashes: RecordedSourceHashes }> {
  await assertNoSymlinkPath(root, PURCHASE_RUN_PATH);
  await assertNoSymlinkPath(root, PURCHASE_EXPORT_PATH);
  const runBytes = await readFile(join(root, PURCHASE_RUN_PATH));
  const purchaseBytes = await readFile(join(root, PURCHASE_EXPORT_PATH));
  const source: unknown = JSON.parse(runBytes.toString('utf8'));
  const purchase: unknown = JSON.parse(purchaseBytes.toString('utf8'));
  const report = validateRecordedPurchase(source, purchase);
  return { source, purchase, report, hashes: { run_sha256: digest(runBytes), purchase_sha256: digest(purchaseBytes) } };
}

async function assertNoSymlinkPath(root: string, relative: string): Promise<void> {
  const parts = relative.split('/');
  let current = root;
  for (const part of parts) {
    current = join(current, part);
    const stat = await lstat(current);
    if (stat.isSymbolicLink()) throw new Error(`Refusing symlink in staging input: ${relative}`);
  }
  if (!(await lstat(current)).isFile()) throw new Error(`Staging input is not a regular file: ${relative}`);
}
function digest(data: string | Buffer): string { return createHash('sha256').update(data).digest('hex'); }
function assertClosedBrowserImports(name: string, source: string, stagedNames: ReadonlySet<string>): void {
  const declarations = /\b(?:import|export)\s+(?:[^'";]*?\s+from\s*)?(['"])([^'"]+)\1/g;
  for (const match of source.matchAll(declarations)) {
    const specifier = match[2];
    if (!specifier.startsWith('./') || !stagedNames.has(specifier.slice(2))) throw new Error(`Unexpected browser import in ${name}: ${specifier}`);
  }
  if (/\bimport\s*\(/.test(source)) throw new Error(`Dynamic browser import found in ${name}`);
}
export async function stageViewer(sourceRoot: string, outputDir: string, revision: string | null = null, releaseTag: string | null = null, recordedReport?: ConsoleReport, sourceReport?: unknown, purchaseEvidence: unknown = null, sourceHashes: RecordedSourceHashes | null = null): Promise<Record<string, unknown>> {
  if (releaseTag !== null && !/^v1\.0\.0-alpha\.(0|[1-9][0-9]*)$/.test(releaseTag)) throw new Error('Invalid viewer release tag');
  if (revision !== null && !/^[0-9a-f]{1,40}$/.test(revision)) throw new Error('Invalid source revision');
  const root = resolve(sourceRoot);
  const output = resolve(outputDir);
  const files: Array<readonly [string, string]> = [...BASE_FILES, REQUIRED_MODE_FILE];
  const copied = new Map<string, Buffer>();
  for (const [source, target] of files) {
    await assertNoSymlinkPath(root, source);
    const content = await readFile(join(root, source));
    if (target.endsWith('.js')) assertClosedBrowserImports(target, content.toString('utf8'), new Set(files.map((entry) => entry[1])));
    copied.set(target, content);
  }
  let html = copied.get('index.html')!.toString('utf8');
  if (!html.includes('<head>')) throw new Error('Source HTML must contain a head element');
  if (/<meta\s+name=["']collective-mode["']/i.test(html)) throw new Error('Source HTML already declares collective-mode');
  if (/<(?:script|link)\b[^>]*(?:https?:|\.\.\/|\/\/)/i.test(html)) throw new Error('Unexpected external or parent asset reference');
  if (!html.includes('href="/style.css"') || !html.includes('src="/app.js"')) throw new Error('Unexpected console asset URLs');
  html = html.replaceAll('href="/style.css"', 'href="./style.css"').replaceAll('src="/app.js"', 'src="./app.js"').replaceAll('href="/"', 'href="./"');
  const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'none'; connect-src 'none'; object-src 'none'; base-uri 'none'; form-action 'none'";
  html = html.replace('<head>', `<head>\n  <meta http-equiv="Content-Security-Policy" content="${csp}">\n  <meta name="referrer" content="no-referrer">`);
  html = html.replace('</head>', `  <meta name="collective-mode" content="viewer">\n  <meta name="collective-revision" content="${revision ?? ''}">\n  <meta name="collective-release" content="${releaseTag?.slice(1) ?? ''}">\n</head>`);
  if (!html.includes('name="collective-mode" content="viewer"')) throw new Error('Could not set viewer mode');
  const report = recordedReport ?? await runScenario({ mode: 'recorded' });
  const payload = { source_report: sourceReport ?? report, purchase_evidence: purchaseEvidence, source_hashes: sourceHashes };
  const reportJson = JSON.stringify(payload).replace(/</g, '\\u003c').replace(/>/g, '\\u003e').replace(/&/g, '\\u0026').replace(/\u2028/g, '\\u2028').replace(/\u2029/g, '\\u2029');
  html = html.replace('</body>', `  <script type="application/json" id="recorded-scenario-report">${reportJson}</script>\n</body>`);
  copied.set('index.html', Buffer.from(html));
  await mkdir(output, { recursive: false });
  const manifest: Record<string, unknown> = {
    schema_version: 1,
    mode: 'viewer',
    report: { run_id: report.run_id, data: report.labels.data, network: report.labels.network, mode: report.labels.mode },
    ...(sourceHashes ? { recorded_evidence: sourceHashes } : {}),
    revision,
    release_tag: releaseTag,
    files: Object.fromEntries([...copied].map(([name, content]) => [name, { sha256: digest(content), bytes: content.byteLength }])),
  };
  for (const [name, content] of copied) await writeFile(join(output, name), content, { flag: 'wx' });
  await writeFile(join(output, 'deployment.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
  return manifest;
}

if (process.argv[1] && resolve(process.argv[1]) === resolve(new URL(import.meta.url).pathname)) {
  if (process.argv.length > 3) throw new Error('Usage: node scripts/stage-viewer.mts [OUTPUT_DIR]');
  const root = process.cwd();
  const firebase = JSON.parse(await readFile(join(root, 'firebase.json'), 'utf8')) as { hosting?: { public?: unknown } };
  if (typeof firebase.hosting?.public !== 'string') throw new Error('firebase.json must define hosting.public');
  const outArg = process.argv[2] ?? firebase.hosting.public;
  if (resolve(root, outArg) !== resolve(root, firebase.hosting.public)) throw new Error('OUTPUT_DIR must match firebase.json hosting.public');
  const revision = await execFileAsync('git', ['rev-parse', 'HEAD'], { cwd: root }).then((result) => result.stdout.trim()).catch(() => null);
  const reviewed = await readReviewedPurchase(root);
  const manifest = await stageViewer(root, outArg, revision, process.env.VIEWER_RELEASE_TAG ?? null, reviewed.report, reviewed.source, reviewed.purchase, reviewed.hashes);
  console.log(JSON.stringify({ output: outArg, mode: 'viewer', revision, assets: Object.keys(manifest.files as object) }));
}
