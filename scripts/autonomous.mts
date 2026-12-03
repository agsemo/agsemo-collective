import { access, mkdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { decideAutonomousAction, purchaseAndReconcile, runAutonomousTask, AUTONOMOUS_SCHEMA_VERSION } from '../src/autonomous.mts';
import { flatAcquisitionMessage, parseFlatProcedure } from '../src/flat-procedure.mts';
import { PostgresPurchaseJournal } from '../src/purchase-postgres.mts';
import { createConfiguredPurchaseJournal } from '../src/purchase-factory.mts';
import { parseProposal, publicAcquisitionMessage } from '../src/proposal.mts';

const USAGE = 'Usage: node scripts/autonomous.mts run ID JOURNAL_DIR TOTAL_MICRO_USDC REQUEST_MICRO_USDC [--format=flat|json] [--network=testnet] [--confirm-spend]';
const ID_PATTERN = /^[a-zA-Z0-9_-]{1,100}$/;
const RESERVED_IDS = ['__proto__', 'constructor', 'prototype'];

async function exists(path: string): Promise<boolean> {
  try {
    await access(path);
    return true;
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'ENOENT') return false;
    throw error;
  }
}

async function main(): Promise<void> {
  const args = process.argv.slice(2);
  const flags = args.filter(arg => arg.startsWith('--'));
  const [action, id, directoryArg, totalArg, requestArg, ...extra] = args.filter(arg => !arg.startsWith('--'));
  if (action !== 'run' || !id || !directoryArg || !totalArg || !requestArg || extra.length > 0) throw Error(USAGE);
  const allowed = ['--confirm-spend', '--format=flat', '--format=json', '--network=testnet'];
  if (flags.some(flag => !allowed.includes(flag)) || flags.filter(flag => flag.startsWith('--format=')).length > 1) throw Error(USAGE);
  const confirm = flags.includes('--confirm-spend');
  const format = flags.includes('--format=json') ? 'json' : 'flat';
  // Any value except empty or 0 blocks the purchase.
  const killSwitch = !['', '0'].includes(process.env.COLLECTIVE_KILL_SWITCH ?? '');
  if (RESERVED_IDS.includes(id) || !ID_PATTERN.test(id)) throw Error('Invalid operation id');
  const total = Number(totalArg);
  const request = Number(requestArg);
  if (!Number.isSafeInteger(total) || total < 1 || !Number.isSafeInteger(request) || request < 1) {
    throw Error('Budgets must be positive integers in micro USDC');
  }

  const directory = resolve(directoryArg);
  const message = format === 'json' ? publicAcquisitionMessage() : flatAcquisitionMessage();

  // Without --confirm-spend: decision only. No key, no journal, no files.
  if (!confirm) {
    const decision = decideAutonomousAction({ maxMicroUsdc: request, budgetMicroUsdc: total, killSwitch });
    console.log(JSON.stringify({
      schema_version: AUTONOMOUS_SCHEMA_VERSION,
      mode: 'decision_only',
      operation_id: id,
      format,
      kill_switch: killSwitch,
      action: decision.action,
      reasons: decision.reasons,
      costs: decision.costs,
      purchase_attempts: 0,
      settlement: 'unverified',
    }));
    process.exitCode = 0;
    return;
  }

  // Refuse before any purchase when the output file already exists.
  const output = join(directory, `${id}-autonomous.json`);
  if (await exists(output)) throw Error(`Output file already exists; refusing before any purchase: ${output}`);
  const apiKey = process.env.TELEGRAPH_API_KEY;
  if (!apiKey) throw Error('TELEGRAPH_API_KEY required');

  const journal = createConfiguredPurchaseJournal({ directory, totalMicroUsdc: total, apiKey });
  try {
  const report = await runAutonomousTask({
    operationId: id,
    message,
    parse: format === 'json' ? parseProposal : parseFlatProcedure,
    purchase: request => purchaseAndReconcile(journal, request),
    maxMicroUsdc: request,
    budgetMicroUsdc: total,
    killSwitch,
    ...(flags.includes('--network=testnet') ? { networkLabel: 'testnet' as const } : {}),
  });
  // The journal is idempotent per id, so a failed write here can be retried without a second purchase.
  await mkdir(directory, { recursive: true, mode: 0o700 });
  // An unresolved delivery gets its own file, so the same id can be resumed without a new purchase.
  const reportFile = report.outcome === 'delivery_unresolved' ? join(directory, `${id}-unresolved-${Date.now()}.json`) : output;
  await writeFile(reportFile, JSON.stringify(report, null, 2), { mode: 0o600, flag: 'wx' });
  console.log(JSON.stringify({ outcome: report.outcome, operation_id: id, purchase_attempts: report.purchase_attempts, report_file: reportFile }));
  process.exitCode = report.outcome === 'purchased_procedure_used' ? 0 : 1;
  } finally {
    if (journal instanceof PostgresPurchaseJournal) await journal.close();
  }
}

try {
  await main();
} catch (error) {
  console.error(error instanceof Error ? error.message : 'Autonomous run failed');
  process.exitCode = 1;
}
