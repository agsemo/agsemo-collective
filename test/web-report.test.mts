import test from 'node:test';
import assert from 'node:assert/strict';
import { runDemo } from '../src/demo.mts';
import { SAMPLE_REPORT } from '../web/fixture.ts';
import { adaptDemoReport, parseConsoleReport } from '../web/report.ts';

const clone = (value: unknown): Record<string, any> => structuredClone(value) as Record<string, any>;

test('the synthetic fixture satisfies the report contract and is labelled', () => {
  const report = parseConsoleReport(clone(SAMPLE_REPORT));
  assert.equal(report.labels.data, 'synthetic');
  assert.equal(report.labels.operator, 'same operator');
  assert.ok(report.tasks && report.tasks.length >= 3);
  const decisions = new Set(report.tasks.map((task) => task.decision));
  assert.deepEqual([...decisions].sort(), ['abstain', 'buy', 'explore', 'reuse', 'revalidate']);
  assert.ok(report.tasks.some((task) => task.outcome.status === 'failed'));
  assert.ok(report.purchases?.some((purchase) => purchase.operation_state === 'unknown'));
  assert.ok(report.operations?.benchmark?.metrics.some((metric) => metric.status === 'insufficient_evidence'));
  for (const capsule of report.capsules ?? []) {
    assert.deepEqual(Object.keys(capsule.evidence).sort(), ['heldout', 'independent_operator', 'reproduced', 'self_reported']);
  }
});

test('the parser accepts a report with every optional section missing', () => {
  const minimal = {
    run_id: 'r1',
    created_at: '2026-01-01T00:00:00.000Z',
    labels: { data: 'synthetic', network: 'none', operator: 'same operator', mode: 'recorded' },
  };
  const report = parseConsoleReport(minimal);
  assert.equal(report.tasks, undefined);
  assert.equal(report.transfer, undefined);
  assert.equal(report.operations, undefined);
  assert.deepEqual(report.limitations, []);
});

test('the parser rejects malformed input with a stable message', () => {
  const broken: Array<[string, (report: Record<string, any>) => void, RegExp]> = [
    ['missing labels', (r) => delete r.labels, /labels/],
    ['unknown network label', (r) => (r.labels.network = 'devnet'), /labels\.network/],
    ['unknown decision', (r) => (r.tasks[0].decision = 'guess'), /tasks\[0\]\.decision/],
    ['task without outcome', (r) => delete r.tasks[0].outcome, /tasks\[0\]\.outcome/],
    ['negative connector calls', (r) => (r.tasks[0].actions[0].connector_calls = -1), /connector_calls/],
    ['float money amount', (r) => (r.purchases[0].reservation.amount = '1e3'), /reservation\.amount/],
    ['unknown payment state', (r) => (r.purchases[0].payment_state = 'paid'), /payment_state/],
    ['missing evidence level', (r) => delete r.capsules[0].evidence.heldout, /evidence\.heldout/],
    ['number beside insufficient evidence', (r) => (r.operations.benchmark.metrics[2].value = 0.1), /value/],
    ['sections of the wrong type', (r) => (r.queue = 'none'), /queue/],
    ['invalid timestamp', (r) => (r.created_at = 'yesterday'), /created_at/],
  ];
  for (const [name, mutate, pattern] of broken) {
    const report = clone(SAMPLE_REPORT);
    mutate(report);
    assert.throws(() => parseConsoleReport(report), (error: unknown) => error instanceof Error && /^Invalid console report: /.test(error.message) && pattern.test(error.message), name);
  }
  for (const value of [null, 'text', 7, [], undefined]) {
    assert.throws(() => parseConsoleReport(value), /Invalid console report/);
  }
});

test('the legacy demo report is adapted without inventing missing sections', async () => {
  const demo = await runDemo();
  const report = parseConsoleReport(adaptDemoReport(demo));
  assert.equal(report.run_id, demo.run_id);
  assert.equal(report.labels.data, 'synthetic');
  assert.equal(report.labels.operator, 'same operator');
  assert.deepEqual(report.tasks?.map((task) => task.agent), ['A', 'B', 'C']);
  assert.equal(report.tasks?.[2].outcome.status, 'refused');
  assert.equal(report.capsules?.[0].lifecycle_state, 'revoked');
  assert.equal(report.capsules?.[0].evidence.independent_operator.state, 'absent');
  assert.equal(report.capsules?.[0].evidence.heldout.state, 'absent');
  assert.equal(report.transfer?.runs.some((run) => run.arm === 'baseline'), false);
  assert.equal(report.transfer?.refusals.length, 1);
  assert.deepEqual(report.purchases, []);
  assert.equal(report.operations?.benchmark, undefined);
  assert.equal(report.operations?.kill_switches, undefined);
  assert.ok(report.queue?.some((item) => item.kind === 'rejection'));
  assert.ok(report.limitations.length > 0);
});

test('the legacy adapter rejects reports without both agents', () => {
  assert.throws(() => adaptDemoReport({ run_id: 'x', agents: [] }), /Invalid console report/);
  assert.throws(() => adaptDemoReport('nope'), /Invalid console report/);
});
