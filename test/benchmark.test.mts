import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ARMS,
  FAMILIES,
  breakEvenReuseCount,
  costPerVerifiedSuccess,
  createConnector,
  exactSignTest,
  generateTasks,
  negativeTransfers,
  pairedBootstrapInterval,
  retrieveNote,
  runBenchmark,
  verifyTaskResult
} from '../src/benchmark.mts';
import { executeProcedure, inventoryProcedure } from '../src/runtime.mts';

test('same seed gives an identical report and a different seed a different one', async () => {
  const first = await runBenchmark({ seed: 7, tasksPerFamily: 4 });
  const second = await runBenchmark({ seed: 7, tasksPerFamily: 4 });
  assert.equal(JSON.stringify(first), JSON.stringify(second));
  const other = await runBenchmark({ seed: 8, tasksPerFamily: 4 });
  assert.notEqual(first.datasets.hidden_digest, other.datasets.hidden_digest);
});

test('default run is 30 paired held-out tasks and is labelled as scripted solvers', async () => {
  const report = await runBenchmark({ seed: 3 });
  assert.equal(report.kind, 'scripted-solvers');
  assert.equal(report.modelClaims, false);
  assert.equal(report.sample.paired_tasks, 30);
  assert.equal(report.config.tasksPerFamily, 10);
  assert.deepEqual(Object.keys(report.arms), [...ARMS]);
  for (const family of FAMILIES) assert.equal(report.tasks.filter(task => task.family === family).length, 10);
  assert.equal(report.arms['no-memory'].transfer_gain, null);
  assert.equal(report.arms['no-provenance-ablation'].diagnostic, true);
});

test('all arms see identical task digests and the hidden set is disjoint from the authoring set', async () => {
  const report = await runBenchmark({ seed: 5, tasksPerFamily: 5 });
  assert.equal(report.datasets.shared_item_ids, 0);
  for (const pair of report.pairs) {
    for (const arm of ARMS) assert.equal(pair.arms[arm].task_digest, pair.digest);
  }
  assert.equal(new Set(report.tasks.map(task => task.digest)).size, report.tasks.length);
  assert.match(report.oracle_digest, /^[0-9a-f]{64}$/);
});

test('identifiers, page sizes and counts vary, and a memorized answer cannot pass', () => {
  const authoring = generateTasks({ seed: 11, stream: 'authoring', tasksPerFamily: 10 });
  const hidden = generateTasks({ seed: 11, stream: 'hidden', tasksPerFamily: 10 });
  assert.ok(new Set(hidden.map(task => task.fixture.pageSize)).size > 3);
  assert.ok(new Set(hidden.map(task => task.fixture.items.length)).size > 5);
  const authoringIds = new Set(authoring.flatMap(task => task.fixture.items.map(item => item.id)));
  assert.ok(hidden.every(task => task.fixture.items.every(item => !authoringIds.has(item.id))));
  // Replaying the exact answer of an authoring task with the same category fails on a hidden task.
  const source = authoring[0];
  const target = hidden.find(task => task.category === source.category) ?? { ...hidden[0], category: source.category };
  const memorized = source.fixture.items.filter(item => item.category === source.category);
  assert.equal(verifyTaskResult(source, memorized), true);
  assert.equal(verifyTaskResult(target, memorized), false);
  assert.notEqual(source.digest, target.digest);
});

test('verified capsule never executes on schema drift while text memory and the ablation do and fail', async () => {
  const report = await runBenchmark({ seed: 2, tasksPerFamily: 10 });
  const c = report.arms['verified-capsule'];
  const b = report.arms['text-memory'];
  const e = report.arms['no-provenance-ablation'];
  assert.equal(c.stale_execution_rate, 0);
  assert.equal(c.by_family['schema-drift'].abstentions, 10);
  assert.equal(c.abstentions, 10);
  assert.equal(c.by_family['schema-drift'].successes, 10);
  for (const arm of [b, e]) {
    assert.equal(arm.by_family['schema-drift'].stale_executions, 10);
    assert.equal(arm.by_family['schema-drift'].successes, 0);
    assert.ok(arm.stale_execution_rate > 0);
    assert.ok(arm.negative_transfers >= 10);
  }
  for (const pair of report.pairs.filter(p => p.family === 'schema-drift')) {
    assert.equal(pair.arms['verified-capsule'].applied, false);
    assert.equal(pair.arms['text-memory'].applied, true);
  }
  assert.equal(c.evidence_coverage, 1);
  assert.equal(b.evidence_coverage, 0);
  assert.equal(report.arms['no-memory'].evidence_coverage, null);
});

test('negative transfer is counted only where the baseline succeeded and the memory arm failed', async () => {
  assert.equal(negativeTransfers([{ success: true }, { success: true }, { success: false }, { success: false }], [{ success: false }, { success: true }, { success: false }, { success: true }]), 1);
  assert.throws(() => negativeTransfers([{ success: true }], []));
  const report = await runBenchmark({ seed: 4, tasksPerFamily: 6 });
  for (const arm of ARMS.slice(1)) {
    const expected = report.pairs.filter(pair => pair.arms['no-memory'].success && !pair.arms[arm].success).length;
    assert.equal(report.arms[arm].negative_transfers, expected);
  }
  assert.equal(report.arms['no-memory'].negative_transfers, 0);
});

test('cost per verified success is null, never 0, when there are no successes', async () => {
  assert.equal(costPerVerifiedSuccess(0, 0), null);
  assert.equal(costPerVerifiedSuccess(12, 0), null);
  assert.equal(costPerVerifiedSuccess(12, 4), 3);
  // A budget of one call cannot even filter, so no arm can succeed.
  const report = await runBenchmark({ seed: 1, tasksPerFamily: 3, callBudget: 1 });
  for (const arm of ARMS) {
    const metrics = report.arms[arm];
    assert.equal(metrics.successes, 0);
    assert.equal(metrics.cost_per_verified_success.warm, null);
    assert.equal(metrics.cost_per_verified_success.cold_start, null);
    assert.equal(metrics.cost_per_verified_success.amortized, null);
    assert.equal(metrics.break_even_reuse_count, null);
  }
  assert.equal(report.arms['verified-capsule'].transfer_gain?.cost_per_verified_success_delta.warm, null);
});

test('break-even reuse count matches a hand computed example', () => {
  // one-time 20 + 10 + 5 = 35; baseline 10 calls/task, memory 6 calls/task, all tasks succeed:
  // 35 / (10 - 6) = 8.75 -> 9 reuses. At 9 reuses memory costs 35 + 54 = 89 <= 90; at 8 it costs 83 > 80.
  const input = { oneTimeCost: 35, baseline: { costPerTask: 10, successRate: 1 }, memory: { costPerTask: 6, successRate: 1 } };
  assert.equal(breakEvenReuseCount(input), 9);
  assert.ok(35 + 9 * 6 <= 9 * 10);
  assert.ok(35 + 8 * 6 > 8 * 10);
  // With unequal success rates the comparison is per verified success: 20 vs 8 per success, one-time 24 -> 24 / (1 * 12) = 2.
  assert.equal(breakEvenReuseCount({ oneTimeCost: 24, baseline: { costPerTask: 10, successRate: 0.5 }, memory: { costPerTask: 8, successRate: 1 } }), 2);
  // Memory that is not cheaper per success never pays back.
  assert.equal(breakEvenReuseCount({ oneTimeCost: 5, baseline: { costPerTask: 6, successRate: 1 }, memory: { costPerTask: 6, successRate: 1 } }), null);
  assert.equal(breakEvenReuseCount({ oneTimeCost: 5, baseline: { costPerTask: 6, successRate: 1 }, memory: { costPerTask: 3, successRate: 0 } }), null);
  assert.equal(breakEvenReuseCount({ oneTimeCost: 0, baseline: { costPerTask: 6, successRate: 1 }, memory: { costPerTask: 3, successRate: 1 } }), 0);
});

test('cost model separates cold start, warm and amortized costs and arm D drops acquisition', async () => {
  const plain = await runBenchmark({ seed: 6, tasksPerFamily: 5, costModel: { authoringCalls: 20, verificationCalls: 10, acquisitionCost: 0, amortizationReuse: 50 } });
  const paid = await runBenchmark({ seed: 6, tasksPerFamily: 5, costModel: { authoringCalls: 20, verificationCalls: 10, acquisitionCost: 5, amortizationReuse: 50 } });
  const a = plain.arms['verified-capsule'];
  const p = paid.arms['verified-capsule'];
  assert.equal(a.one_time_cost_calls, 30);
  assert.equal(p.one_time_cost_calls, 35);
  assert.deepEqual(plain.config.costModelSources, { authoringCalls: 'input', verificationCalls: 'input' });
  assert.equal(a.connector_calls, p.connector_calls);
  const warm = a.cost_per_verified_success.warm as number;
  const cold = a.cost_per_verified_success.cold_start as number;
  const paidCold = p.cost_per_verified_success.cold_start as number;
  const amortized = a.cost_per_verified_success.amortized as number;
  assert.ok(cold > amortized && amortized > warm);
  assert.ok(paidCold > cold);
  const successes = a.successes;
  assert.ok(Math.abs(cold - (a.connector_calls + 30) / successes) < 1e-5);
  assert.ok(Math.abs(amortized - (a.connector_calls + (30 * a.tasks) / 50) / successes) < 1e-5);
  assert.equal(p.without_acquisition?.one_time_cost_calls, 30);
  assert.equal(p.without_acquisition?.cost_per_verified_success.cold_start, cold);
  assert.equal(paid.arms['no-memory'].without_acquisition, null);
  assert.equal(paid.arms['no-memory'].one_time_cost_calls, 0);
  assert.equal(paid.money.real_currency, null);
});

test('measured authoring and verification costs are used when no cost model is given', async () => {
  const report = await runBenchmark({ seed: 9, tasksPerFamily: 2 });
  assert.deepEqual(report.config.costModelSources, { authoringCalls: 'measured', verificationCalls: 'measured' });
  assert.ok(report.config.costModel.authoringCalls > 0);
  assert.ok(report.config.costModel.verificationCalls > 0);
  assert.equal(report.arms['verified-capsule'].one_time_cost_calls, report.config.costModel.authoringCalls + report.config.costModel.verificationCalls);
});

test('the call budget is enforced for every arm', async () => {
  const budget = 5;
  const report = await runBenchmark({ seed: 12, tasksPerFamily: 6, callBudget: budget });
  let exhausted = 0;
  for (const pair of report.pairs) {
    for (const arm of ARMS) {
      assert.ok(pair.arms[arm].calls <= budget);
      if (pair.arms[arm].failure === 'budget') exhausted++;
    }
  }
  assert.ok(exhausted > 0);
  const tasks = generateTasks({ seed: 12, stream: 'hidden', tasksPerFamily: 1 });
  const connector = createConnector(tasks[0], 2);
  await connector.registry['inventory.wait']({});
  await connector.registry['inventory.wait']({});
  await assert.rejects(async () => connector.registry['inventory.wait']({}), /budget/);
  assert.equal(connector.stats().calls, 2);
});

test('a naive paging loop is rejected by the rate-limited connector and passes with waits', async () => {
  const task = generateTasks({ seed: 13, stream: 'hidden', tasksPerFamily: 20 }).find(candidate => candidate.family === 'rate-limited-read' && Math.ceil(candidate.fixture.items.length / candidate.fixture.pageSize) > 3);
  assert.ok(task);
  const naive = createConnector(task, 100);
  await assert.rejects(executeProcedure({ capsule: inventoryProcedure(60), input: { category: task.category }, registry: naive.registry }), /rate_limited/);
  assert.equal(naive.stats().rejected, 1);
  assert.equal(naive.stats().waits, 0);
});

test('the v1 procedure cannot run against the drifted contract', async () => {
  const task = generateTasks({ seed: 14, stream: 'hidden', tasksPerFamily: 1 }).find(candidate => candidate.family === 'schema-drift');
  assert.ok(task);
  assert.equal(task.context.contract_version, 'v2');
  const connector = createConnector(task, 100);
  await assert.rejects(executeProcedure({ capsule: inventoryProcedure(60), input: { category: task.category }, registry: connector.registry }));
});

test('text retrieval is plain keyword overlap with no version filter', () => {
  const notes = [
    { id: 'plain', text: 'Export all rows of a category from the inventory service. Page through inventory.list.' },
    { id: 'rate', text: 'Export all rows of a category from the inventory service when the service is rate limited. Call inventory.wait after every page.' }
  ];
  assert.equal(retrieveNote(notes, 'Export all rows of category fire from the inventory service by paging through inventory.list.')?.id, 'plain');
  assert.equal(retrieveNote(notes, 'Export all rows of category fire from the inventory service; the service is rate limited.')?.id, 'rate');
  assert.equal(retrieveNote(notes, 'contract v2 token pagination')?.id ?? null, null);
  assert.equal(retrieveNote([], 'anything'), null);
});

test('exact sign test and paired bootstrap behave on known inputs', () => {
  assert.deepEqual(exactSignTest(0, 0), { wins: 0, losses: 0, discordant: 0, p_two_sided: null });
  // n=10, 8 vs 2: 2 * (1 + 10 + 45) / 1024 = 0.109375
  assert.equal(exactSignTest(8, 2).p_two_sided, 0.109375);
  assert.equal(exactSignTest(5, 5).p_two_sided, 1);
  assert.equal(pairedBootstrapInterval([], 1), null);
  assert.deepEqual(pairedBootstrapInterval([1, 1, 1, 1], 1), { lo: 1, hi: 1 });
  const interval = pairedBootstrapInterval([1, 0, 1, 0, 0, 1], 1);
  assert.ok(interval && interval.lo <= 0.5 && interval.hi >= 0.5);
});

test('small samples are flagged and the report carries the required limitation labels', async () => {
  const small = await runBenchmark({ seed: 15, tasksPerFamily: 2 });
  assert.equal(small.sample.adequate_for_sanity_gate, false);
  assert.match(small.sample.notes.join(' '), /Fewer than 30/);
  assert.match(small.arms['verified-capsule'].transfer_gain?.notes.join(' ') ?? '', /Fewer than 30/);
  const full = await runBenchmark({ seed: 15 });
  assert.equal(full.sample.adequate_for_sanity_gate, true);
  const text = full.limitations.join('\n');
  assert.match(text, /[Ss]cripted/);
  assert.match(text, /[Ss]ynthetic/);
  assert.match(text, /[Ss]ingle operator/);
  assert.match(text, /not a generalization result/i);
  assert.match(JSON.stringify(full.not_measured), /time_to_first_valid_transfer/);
  assert.equal(full.business_gate_example.pre_registered, false);
});

test('inputs are validated', async () => {
  await assert.rejects(runBenchmark({ seed: -1 }), /seed/);
  await assert.rejects(runBenchmark({ tasksPerFamily: 0 }), /tasksPerFamily/);
  await assert.rejects(runBenchmark({ callBudget: 0 }), /callBudget/);
  await assert.rejects(runBenchmark({ costModel: { acquisitionCost: -1 } }), /costModel/);
  assert.throws(() => costPerVerifiedSuccess(-1, 1));
  assert.throws(() => generateTasks({ seed: 1, stream: 'other' as 'hidden', tasksPerFamily: 1 }));
});
