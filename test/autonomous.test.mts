import test from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { access, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { purchaseAndReconcile, runAutonomousTask, type AutonomousEvent, type AutonomousReport } from '../src/autonomous.mts';
import { PurchaseJournal } from '../src/purchase.mts';
import type { JsonFetch } from '../src/wire.mts';
import { parseProposal } from '../src/proposal.mts';
import { flatAcquisitionMessage, parseFlatProcedure } from '../src/flat-procedure.mts';

const script = fileURLToPath(new URL('../scripts/autonomous.mts', import.meta.url));
const modelAnswer = await readFile(fileURLToPath(new URL('../examples/model-procedure.json', import.meta.url)), 'utf8');
const forbiddenNetwork = 'data:text/javascript,globalThis.fetch=()=>{throw new Error("NETWORK_FORBIDDEN")};';
const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
const execute = promisify(execFile);

type Reply = { status: number; body: unknown } | { throws: string };

// Fake provider: returns scripted replies in order and counts every request.
function scriptedFetch(replies: Reply[]) {
  const calls: Array<{ url: string; method: string }> = [];
  const fetchImpl: JsonFetch = async (url, options) => {
    calls.push({ url: String(url), method: options?.method ?? 'GET' });
    const reply = replies[Math.min(calls.length - 1, replies.length - 1)];
    if ('throws' in reply) throw new Error(reply.throws);
    return { ok: reply.status >= 200 && reply.status < 300, status: reply.status, json: async () => reply.body };
  };
  return { fetchImpl, calls };
}

const complete = (overrides: Record<string, unknown> = {}): Reply => ({
  status: 200,
  body: { status: 'complete', jobId: 'job-1', answer: modelAnswer, costUsd: 0.00002, ...overrides },
});

async function withTempDir<T>(fn: (directory: string) => Promise<T>): Promise<T> {
  const directory = await mkdtemp(join(tmpdir(), 'collective-autonomous-'));
  try {
    return await fn(directory);
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}

interface RunOptions {
  directory: string;
  fetchImpl: JsonFetch;
  id?: string;
  maxMicroUsdc?: number;
  budgetMicroUsdc?: number;
  killSwitch?: boolean;
  events?: AutonomousEvent[];
}

async function run(options: RunOptions): Promise<AutonomousReport> {
  const journal = new PurchaseJournal({ directory: options.directory, totalMicroUsdc: options.budgetMicroUsdc ?? 1_000_000, apiKey: 'test-key', fetchImpl: options.fetchImpl });
  return runAutonomousTask({
    operationId: options.id ?? 'task-1',
    message: 'Public task: export all full records matching input.category',
    parse: parseProposal,
    purchase: request => journal.perform(request),
    maxMicroUsdc: options.maxMicroUsdc ?? 500_000,
    budgetMicroUsdc: options.budgetMicroUsdc ?? 1_000_000,
    killSwitch: options.killSwitch ?? false,
    onEvent: event => options.events?.push(event),
  });
}

function assertNoUse(report: AutonomousReport): void {
  assert.equal(report.used_purchased_content, false);
  assert.equal(report.settlement, 'unverified');
  assert.deepEqual(report.labels, ['synthetic data', 'same operator']);
}

test('delivered complete procedure is verified and used', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([complete()]);
    const events: AutonomousEvent[] = [];
    const report = await run({ directory, fetchImpl, events });
    assert.equal(report.outcome, 'purchased_procedure_used');
    assert.equal(report.used_purchased_content, true);
    assert.equal(report.purchase_attempts, 1);
    assert.equal(calls.length, 1);
    assert.equal(calls[0].method, 'POST');
    assert.equal(report.decision.action, 'buy');
    assert.equal(report.reported_cost_usd, 0.00002);
    assert.equal(report.answer_sha256, sha(modelAnswer));
    assert.equal(report.job_id, 'job-1');
    assert.equal(report.failure, null);
    assert.equal(report.local_exploration, null);
    assert.ok(report.transfer);
    assert.deepEqual(Object.values(report.transfer.checks), [true, true, true, true]);
    assert.deepEqual(report.labels, ['synthetic data', 'same operator']);
    assert.equal(report.settlement, 'unverified');
    assert.deepEqual(events.map(event => event.type), ['decision', 'purchase_requested', 'purchase_returned', 'parsed', 'transfer_checked', 'outcome']);
    assert.equal(report.events.length, events.length);
  });
});

test('success without a provider cost reports null, not zero', async () => {
  await withTempDir(async directory => {
    const { fetchImpl } = scriptedFetch([{ status: 200, body: { status: 'complete', jobId: 'job-2', answer: modelAnswer } }]);
    const report = await run({ directory, fetchImpl });
    assert.equal(report.outcome, 'purchased_procedure_used');
    assert.equal(report.reported_cost_usd, null);
  });
});

test('malformed JSON is rejected at the parse phase with a local exploration only', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([complete({ answer: '{"steps":[' })]);
    const report = await run({ directory, fetchImpl });
    assert.equal(report.outcome, 'purchased_procedure_rejected');
    assert.equal(report.failure?.phase, 'parse');
    assert.equal(report.transfer, null);
    assert.equal(report.purchase_attempts, 1);
    assert.equal(calls.length, 1);
    assert.ok(report.local_exploration);
    assert.equal(report.local_exploration.used_purchased_content, false);
    assert.ok(report.local_exploration.report);
    assert.match(report.local_exploration.procedure_origin, /authored in code/);
    assertNoUse(report);
  });
});

test('a procedure that runs but returns a wrong result is rejected at execution and verification', async () => {
  await withTempDir(async directory => {
    const wrong = JSON.stringify({ steps: [{ op: 'return', value: { literal: [] } }] });
    const { fetchImpl, calls } = scriptedFetch([complete({ answer: wrong })]);
    const report = await run({ directory, fetchImpl });
    assert.equal(report.outcome, 'purchased_procedure_rejected');
    assert.equal(report.failure?.phase, 'execution_and_verification');
    assert.equal(report.transfer, null);
    assert.equal(calls.length, 1);
    assertNoUse(report);
  });
});

test('a 202 running reply is delivery_unresolved with no exploration and no second purchase', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([{ status: 202, body: { status: 'running', jobId: 'job-running' } }]);
    const report = await run({ directory, fetchImpl });
    assert.equal(report.outcome, 'delivery_unresolved');
    assert.equal(report.purchase_state, 'running');
    assert.equal(report.http_status, 202);
    assert.equal(report.job_id, 'job-running');
    assert.equal(report.transfer, null);
    assert.equal(report.local_exploration, null);
    assert.equal(report.reported_cost_usd, null);
    assert.equal(report.purchase_attempts, 1);
    assert.equal(calls.length, 1);
    assertNoUse(report);
  });
});

test('a network exception is delivery_unresolved and state stays unknown', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([{ throws: 'socket hang up' }]);
    const report = await run({ directory, fetchImpl });
    assert.equal(report.outcome, 'delivery_unresolved');
    assert.equal(report.purchase_state, 'unknown');
    assert.equal(report.local_exploration, null);
    assert.equal(calls.length, 1);
    assertNoUse(report);
  });
});

test('a kill switch means no purchase and no provider call', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([complete()]);
    const report = await run({ directory, fetchImpl, killSwitch: true });
    assert.equal(report.decision.action, 'abstain');
    assert.ok(report.decision.reasons.includes('kill-switch'));
    assert.equal(report.decision.inputs.kill_switch, true);
    assert.equal(report.outcome, 'not_purchased');
    assert.equal(report.purchase_attempts, 0);
    assert.equal(report.transfer, null);
    assert.equal(report.local_exploration, null);
    assert.equal(calls.length, 0);
    assertNoUse(report);
  });
});

test('insufficient budget means no purchase and no provider call', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([complete()]);
    const report = await run({ directory, fetchImpl, maxMicroUsdc: 500_000, budgetMicroUsdc: 400_000 });
    assert.equal(report.decision.action, 'abstain');
    assert.ok(report.decision.reasons.includes('purchase-over-budget'));
    assert.equal(report.decision.inputs.budget_micro_usdc, 400_000);
    assert.equal(report.decision.costs.affordable.buy, false);
    assert.equal(report.outcome, 'not_purchased');
    assert.equal(report.purchase_attempts, 0);
    assert.equal(calls.length, 0);
    assertNoUse(report);
  });
});

test('repeating the same id makes only one POST and keeps the outcome', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([complete()]);
    const first = await run({ directory, fetchImpl, id: 'repeat-1' });
    const second = await run({ directory, fetchImpl, id: 'repeat-1' });
    assert.equal(calls.length, 1);
    assert.equal(calls.filter(call => call.method === 'POST').length, 1);
    assert.equal(first.outcome, 'purchased_procedure_used');
    assert.equal(second.outcome, 'purchased_procedure_used');
    assert.equal(second.reported_cost_usd, first.reported_cost_usd);
  });
});

test('used_purchased_content is true only for a successful purchase', async () => {
  await withTempDir(async directory => {
    const cases: Array<{ fetchImpl: JsonFetch; options?: Partial<RunOptions>; outcome: AutonomousReport['outcome'] }> = [
      { fetchImpl: scriptedFetch([complete()]).fetchImpl, outcome: 'purchased_procedure_used' },
      { fetchImpl: scriptedFetch([complete({ answer: '{' })]).fetchImpl, outcome: 'purchased_procedure_rejected' },
      { fetchImpl: scriptedFetch([{ status: 202, body: { status: 'running', jobId: 'j' } }]).fetchImpl, outcome: 'delivery_unresolved' },
      { fetchImpl: scriptedFetch([{ throws: 'boom' }]).fetchImpl, outcome: 'delivery_unresolved' },
      { fetchImpl: scriptedFetch([complete()]).fetchImpl, options: { killSwitch: true }, outcome: 'not_purchased' },
      { fetchImpl: scriptedFetch([complete()]).fetchImpl, options: { budgetMicroUsdc: 1 }, outcome: 'not_purchased' },
    ];
    for (const [index, item] of cases.entries()) {
      const report = await run({ directory, fetchImpl: item.fetchImpl, id: `case-${index}`, ...item.options });
      assert.equal(report.outcome, item.outcome, `case ${index}`);
      assert.equal(report.used_purchased_content, item.outcome === 'purchased_procedure_used', `case ${index}`);
    }
  });
});

test('a failed provider status stays unresolved with no reported cost', async () => {
  await withTempDir(async directory => {
    const { fetchImpl } = scriptedFetch([{ status: 200, body: { status: 'failed', jobId: 'job-f' } }]);
    const report = await run({ directory, fetchImpl });
    assert.equal(report.outcome, 'delivery_unresolved');
    assert.equal(report.reported_cost_usd, null);
  });
});

test('invalid operation ids are refused before any purchase', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([complete()]);
    for (const id of ['constructor', 'a/b', '']) {
      await assert.rejects(run({ directory, fetchImpl, id }), /Invalid operation id/);
    }
    assert.equal(calls.length, 0);
  });
});

test('CLI without --confirm-spend prints the decision with no key, no journal and no files', async () => {
  await withTempDir(async parent => {
    const directory = join(parent, 'journal');
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.TELEGRAPH_API_KEY;
    const { stdout } = await execute(process.execPath, ['--import', forbiddenNetwork, script, 'run', 'cli-1', directory, '1000000', '500000'], { env, timeout: 15000 });
    const decision = JSON.parse(stdout);
    assert.equal(decision.mode, 'decision_only');
    assert.equal(decision.action, 'buy');
    assert.equal(decision.purchase_attempts, 0);
    await assert.rejects(access(directory), (error: unknown) => (error as { code?: string }).code === 'ENOENT');
  });
});

test('CLI refuses an existing output file before any purchase, without a key', async () => {
  await withTempDir(async directory => {
    const output = join(directory, 'cli-2-autonomous.json');
    await writeFile(output, '{"kept":true}', { mode: 0o600 });
    const env: NodeJS.ProcessEnv = { ...process.env };
    delete env.TELEGRAPH_API_KEY;
    await assert.rejects(
      execute(process.execPath, ['--import', forbiddenNetwork, script, 'run', 'cli-2', directory, '1000000', '500000', '--confirm-spend'], { env, timeout: 15000 }),
      (error: unknown) => {
        const failure = error as { code: number; stderr: string };
        assert.equal(failure.code, 1);
        assert.match(failure.stderr, /already exists/);
        assert.doesNotMatch(failure.stderr, /NETWORK_FORBIDDEN/);
        return true;
      },
    );
    assert.equal(await readFile(output, 'utf8'), '{"kept":true}');
    await assert.rejects(access(join(directory, 'operations.json')));
  });
});

const flatAnswer = [
  'SET buffer []',
  'SET cursor null',
  'REPEAT 100',
  'CALL page inventory.list cursor=state.cursor',
  'APPEND buffer results.page.data 1000',
  'SET cursor results.page.next_cursor',
  'UNTIL EQ state.cursor null',
  'CALL selected inventory.filter rows=state.buffer category=input.category',
  'RETURN results.selected',
].join('\n');

test('a pending flat answer is resumed by GET only, then verified and used', async () => {
  await withTempDir(async directory => {
    const running: Reply = { status: 202, body: { status: 'running', jobId: 'job-slow' } };
    const { fetchImpl, calls } = scriptedFetch([running, running, { status: 500, body: {} }, complete({ jobId: 'job-slow', answer: flatAnswer })]);
    const journal = new PurchaseJournal({ directory, totalMicroUsdc: 300_000, apiKey: 'test-key', fetchImpl });
    const attempt = (polls: number) => runAutonomousTask({
      operationId: 'slow-1', message: flatAcquisitionMessage(), parse: parseFlatProcedure, maxMicroUsdc: 300_000, budgetMicroUsdc: 300_000,
      networkLabel: 'testnet', purchase: request => purchaseAndReconcile(journal, request, { polls, delayMs: 0 }),
    });
    const first = await attempt(1);
    assert.equal(first.outcome, 'delivery_unresolved');
    assert.equal(first.used_purchased_content, false);
    const second = await attempt(2);
    assert.equal(second.outcome, 'purchased_procedure_used');
    assert.equal(second.used_purchased_content, true);
    assert.ok(second.labels.includes('testnet'));
    assert.deepEqual(calls.map(call => call.method), ['POST', 'GET', 'GET', 'GET']);
  });
});

test('an operation without a job id is never polled', async () => {
  await withTempDir(async directory => {
    const { fetchImpl, calls } = scriptedFetch([{ throws: 'socket hang up' }]);
    const journal = new PurchaseJournal({ directory, totalMicroUsdc: 10, apiKey: 'test-key', fetchImpl });
    const operation = await purchaseAndReconcile(journal, { id: 'lost-1', message: 'public', maxMicroUsdc: 10 }, { polls: 3, delayMs: 0 });
    assert.equal(operation.state, 'unknown');
    assert.equal(calls.length, 1);
  });
});

test('CLI kill switch blocks a confirmed run before any network request', async () => {
  await withTempDir(async directory => {
    const env = { ...process.env, TELEGRAPH_API_KEY: 'test-key', COLLECTIVE_KILL_SWITCH: '1' };
    await assert.rejects(execute(process.execPath, ['--import', forbiddenNetwork, script, 'run', 'cli-3', directory, '300000', '300000', '--confirm-spend'], { env, timeout: 15000 }));
    const report = JSON.parse(await readFile(join(directory, 'cli-3-autonomous.json'), 'utf8'));
    assert.equal(report.outcome, 'not_purchased');
    assert.ok(report.decision.reasons.includes('kill-switch'));
    await assert.rejects(access(join(directory, 'operations.json')));
  });
});
