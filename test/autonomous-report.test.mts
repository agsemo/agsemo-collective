import test from 'node:test';
import assert from 'node:assert/strict';
import { runDemo } from '../src/demo.mts';
import {
  AUTONOMOUS_BUNDLE_FORMAT,
  adaptAutonomousReport,
  isAutonomousReport,
  parseConsoleReport,
  parseAutonomousBundle,
} from '../web/report.ts';

const baseReport = (overrides: Record<string, unknown> = {}) => ({
  schema_version: 1,
  operation_id: 'operation-1',
  request_sha256: 'a'.repeat(64),
  job_id: null,
  purchase_state: null,
  http_status: null,
  decision: {
    action: 'abstain',
    reasons: ['Budget or policy prevented purchase'],
    costs: {
      explore: null,
      revalidate: null,
      buy: 500000,
      budgetRemaining: 0,
      affordable: { explore: false, revalidate: false, buy: false },
    },
    inputs: { max_micro_usdc: 500000, budget_micro_usdc: 0, kill_switch: false },
  },
  outcome: 'not_purchased',
  failure: null,
  answer_sha256: null,
  reported_cost_usd: null,
  settlement: 'unverified',
  purchase_attempts: 0,
  used_purchased_content: false,
  transfer: null,
  local_exploration: null,
  labels: ['synthetic data', 'same operator'],
  events: [{ type: 'decision', action: 'abstain' }, { type: 'outcome', reason: 'not_purchased' }],
  ...overrides,
});

test('not-purchased report keeps unknown costs and creates no purchase success', () => {
  const source = baseReport();
  assert.equal(isAutonomousReport(source), true);
  const adapted = adaptAutonomousReport(source);
  assert.equal(adapted.tasks?.[0].outcome.status, 'refused');
  assert.deepEqual(adapted.purchases, []);
  assert.equal(adapted.transfer, undefined);
  assert.equal(adapted.created_at, 'not stated');
  assert.equal(adapted.raw, source);
  assert.equal(parseConsoleReport(adapted).created_at, 'not stated');
  assert.ok(adapted.limitations.some((item) => item.includes('cost is unknown')));
});

test('used and rejected outcomes only show purchased transfer when the purchased procedure passed', async () => {
  const transfer = await runDemo();
  const usedSource = baseReport({
    decision: { ...baseReport().decision as object, action: 'buy' },
    outcome: 'purchased_procedure_used',
    purchase_state: 'delivered',
    job_id: 'job-1',
    http_status: 200,
    purchase_attempts: 1,
    used_purchased_content: true,
    reported_cost_usd: 0.00002,
    answer_sha256: 'b'.repeat(64),
    events: [
      { type: 'decision', action: 'buy' },
      { type: 'purchase_requested' },
      { type: 'purchase_returned', state: 'delivered' },
      { type: 'parsed' },
      { type: 'transfer_checked', passed: true },
      { type: 'outcome', reason: 'purchased_procedure_used' },
    ],
    transfer,
  });
  const used = adaptAutonomousReport(usedSource);
  assert.equal(used.transfer?.capsule_id, transfer.capsule.capsule_id);
  assert.equal(used.tasks?.[0].outcome.status, 'succeeded');
  assert.equal(used.purchases?.[0].actual_cost?.amount, '0.00002');
  assert.equal(used.purchases?.[0].payment_state, 'unknown');
  assert.equal(used.purchases?.[0].accounting_evidence, 'none');
  assert.equal(parseConsoleReport(used).created_at, transfer.created_at);
  assert.match(used.tasks?.[0].outcome.checked ?? '', /Request SHA-256/);
  assert.match(used.tasks?.[0].outcome.checked ?? '', /Answer SHA-256/);
  assert.deepEqual(used.tasks?.map((task) => task.agent), ['Provider', 'Runner', 'A', 'B', 'C']);
  assert.match(used.tasks?.[0].outcome.summary ?? '', /job-1/);
  assert.equal(used.tasks?.[1].outcome.status, 'succeeded');
  assert.match(used.tasks?.[2].outcome.summary ?? '', /7 of 7 matching records/);
  assert.match(used.tasks?.[3].outcome.summary ?? '', /15 of 15 matching records/);
  assert.equal(used.tasks?.[4].outcome.status, 'refused');
  assert.ok(used.tasks?.every((task) => !`${task.outcome.summary} ${task.outcome.checked}`.includes('trial')));
  assert.equal(used.tasks?.[2].cost, undefined);
  assert.equal(used.tasks?.[3].cost, undefined);

  const rejectedSource = baseReport({
    decision: { ...baseReport().decision as object, action: 'buy' },
    outcome: 'purchased_procedure_rejected',
    failure: { phase: 'parse', error_type: 'SyntaxError', reason: 'Delivered answer is not a valid bounded procedure' },
    purchase_state: 'delivered',
    purchase_attempts: 1,
    transfer: null,
  });
  const rejected = adaptAutonomousReport(rejectedSource);
  assert.equal(rejected.tasks?.[0].outcome.status, 'succeeded');
  assert.equal(rejected.tasks?.[1].outcome.status, 'failed');
  assert.equal(rejected.transfer, undefined);
  assert.equal(rejected.purchases?.[0].operation_state, 'delivered');
  assert.equal(parseConsoleReport(rejected).created_at, 'not stated');

  const invalidChecks = structuredClone(usedSource);
  ((invalidChecks.transfer as unknown) as Record<string, any>).checks.transfer = false;
  assert.throws(() => adaptAutonomousReport(invalidChecks), /transfer\.checks\.transfer/);

  const missingTimestamp = structuredClone(usedSource);
  delete ((missingTimestamp.transfer as unknown) as Record<string, any>).created_at;
  const unknownTime = adaptAutonomousReport(missingTimestamp);
  assert.equal(unknownTime.created_at, 'not stated');
  assert.equal(parseConsoleReport(unknownTime).created_at, 'not stated');
  const invalidCapsuleTime = structuredClone(used);
  (invalidCapsuleTime.capsules?.[0].validity as { expires_at?: string }).expires_at = 'not stated';
  assert.throws(() => parseConsoleReport(invalidCapsuleTime), /capsules\[0\]\.validity\.expires_at/);
});

test('local fallback is a distinct built-in control, never a purchased transfer', async () => {
  const localRun = await runDemo();
  const source = baseReport({
    decision: { ...baseReport().decision as object, action: 'buy' },
    outcome: 'purchased_procedure_rejected',
    failure: { phase: 'parse', error_type: 'SyntaxError', reason: 'Delivered answer is not a valid bounded procedure' },
    purchase_state: 'delivered',
    purchase_attempts: 1,
    local_exploration: {
      used_purchased_content: false,
      procedure_origin: 'Built-in procedure authored in code, not discovered by a model or purchased',
      report: localRun,
      error_type: null,
    },
  });
  const adapted = adaptAutonomousReport(source);
  assert.equal(adapted.transfer, undefined);
  assert.equal(adapted.tasks?.length, 3);
  assert.equal(adapted.tasks?.[0].outcome.status, 'succeeded');
  assert.equal(adapted.tasks?.[1].outcome.status, 'failed');
  assert.equal(adapted.tasks?.[2].outcome.status, 'succeeded');
  assert.doesNotThrow(() => parseConsoleReport(adapted));
  assert.match(adapted.tasks?.[2].outcome.summary ?? '', /not used/);
  assert.match(adapted.tasks?.[2].title ?? '', /Built-in/);
});

test('unresolved delivery remains pending with unknown cost and no transfer', () => {
  const source = baseReport({
    decision: { ...baseReport().decision as object, action: 'buy' },
    outcome: 'delivery_unresolved',
    failure: { phase: 'delivery', error_type: 'DeliveryUnresolved', reason: 'Purchase state is running; not confirmed' },
    purchase_state: 'running',
    job_id: 'job-running',
    purchase_attempts: 1,
  });
  const adapted = adaptAutonomousReport(source);
  assert.equal(adapted.tasks?.[0].outcome.status, 'pending');
  assert.equal(parseConsoleReport(adapted).created_at, 'not stated');
  assert.equal(adapted.transfer, undefined);
  assert.equal(adapted.purchases?.[0].operation_state, 'dispatched');
  assert.equal(adapted.purchases?.[0].actual_cost, undefined);
  assert.match(adapted.purchases?.[0].note ?? '', /unknown/);
});

test('versioned autonomous bundles preserve their unchanged source and reject malformed schemas', async () => {
  const source = baseReport();
  const result = parseAutonomousBundle({ bundle_format: AUTONOMOUS_BUNDLE_FORMAT, source_report: source });
  assert.equal(result.source, source);
  assert.equal(result.report.raw, source);
  assert.throws(() => parseAutonomousBundle({ bundle_format: 'agsemo-autonomous-evidence/2', source_report: source }), /bundle_format/);
  assert.throws(() => adaptAutonomousReport({ ...source, request_sha256: 'bad' }), /request_sha256/);
  assert.throws(() => adaptAutonomousReport({ ...source, outcome: 'purchased_procedure_used', used_purchased_content: false }), /used_purchased_content/);
  const malformedLocal = baseReport({ local_exploration: { used_purchased_content: true } });
  assert.throws(() => adaptAutonomousReport(malformedLocal), /used_purchased_content/);
  const demo = await runDemo();
  assert.doesNotThrow(() => parseAutonomousBundle({ bundle_format: AUTONOMOUS_BUNDLE_FORMAT, source_report: baseReport({ outcome: 'purchased_procedure_used', decision: { ...baseReport().decision as object, action: 'buy' }, purchase_state: 'delivered', purchase_attempts: 1, used_purchased_content: true, transfer: demo }) }));
});
