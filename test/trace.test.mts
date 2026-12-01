import test from 'node:test';
import assert from 'node:assert/strict';
import { createInventoryFixture, executeProcedure, inventoryProcedure, inventoryRegistry } from '../src/runtime.mts';
import type { Json, Procedure, Registry, RunEvent } from '../src/runtime.mts';
import { operationsOf, procedureDigest, recordRun, replay, verifyTrace } from '../src/trace.mts';
import type { RunMeta, RunTrace } from '../src/trace.mts';

const items = [
  { id: 'a', category: 'fire', value: 1 },
  { id: 'b', category: 'water', value: 2 },
  { id: 'c', category: 'fire', value: 3 },
  { id: 'd', category: 'earth', value: 4 },
  { id: 'e', category: 'fire', value: 5 }
];
const meta = (): RunMeta => ({
  run_id: 'run-1',
  agent: 'agent-a',
  task: 'list fire items',
  environment: { domain: 'inventory', contract_version: 'v1' },
  runtime_version: 'runtime-0.1',
  policy_ref: 'policy-1'
});

function countingRegistry(pageSize = 2) {
  const registry = inventoryRegistry(createInventoryFixture({ items, pageSize }));
  const counter = { calls: 0 };
  const wrapped: Registry = Object.fromEntries(Object.entries(registry).map(([name, fn]) => [name, (params: Json) => { counter.calls++; return fn(params); }]));
  return { registry: wrapped, counter };
}

async function recorded() {
  const { registry, counter } = countingRegistry();
  const run = await recordRun({ procedure: inventoryProcedure(10), input: { category: 'fire' }, registry, meta: meta() });
  return { run, counter };
}

test('onEvent is optional and does not change the return shape', async () => {
  const { registry } = countingRegistry();
  const plain = await executeProcedure({ capsule: inventoryProcedure(10), input: { category: 'fire' }, registry });
  const events: RunEvent[] = [];
  const watched = await executeProcedure({ capsule: inventoryProcedure(10), input: { category: 'fire' }, registry: countingRegistry().registry, onEvent: e => { events.push(e); } });
  assert.deepEqual(Object.keys(plain).sort(), ['result', 'trace']);
  assert.deepEqual(watched, plain);
  assert.ok(events.length > 0);
});

test('events are ordered and describe steps, calls, loop and outcome', async () => {
  const events: RunEvent[] = [];
  const { registry } = countingRegistry();
  await executeProcedure({ capsule: inventoryProcedure(10), input: { category: 'fire' }, registry, onEvent: e => { events.push(e); } });
  assert.deepEqual(events.map(e => e.seq), events.map((_, i) => i));
  assert.equal(events[0]!.type, 'step_started');
  assert.equal(events.at(-1)!.type, 'outcome');
  const calls = events.filter(e => e.type === 'call');
  assert.equal(calls.length, 4);
  const loop = events.find(e => e.type === 'loop');
  assert.ok(loop && loop.type === 'loop');
  assert.equal(loop.iterations, 3);
  assert.equal(loop.exhausted, false);
  // The loop event comes after the calls made inside the loop body and before the filter call.
  const firstFilter = events.findIndex(e => e.type === 'call' && e.operation_id === 'inventory.filter');
  assert.ok(events.indexOf(loop) < firstFilter);
  assert.ok(calls.every(c => c.type === 'call' && /^[0-9a-f]{64}$/.test(c.params_digest) && /^[0-9a-f]{64}$/.test(c.result_digest) && c.result_size > 0 && c.duration_ms >= 0));
  const outcome = events.at(-1)!;
  assert.ok(outcome.type === 'outcome' && outcome.ok && outcome.calls === 4);
});

test('assertion results and errors are reported', async () => {
  const events: RunEvent[] = [];
  const capsule = { steps: [{ op: 'assert', test: { eq: [{ literal: 1 }, { literal: 2 }] }, message: 'one is not two' }, { op: 'return', value: 1 }] };
  await assert.rejects(executeProcedure({ capsule, onEvent: e => { events.push(e); } }), /one is not two/);
  const check = events.find(e => e.type === 'assertion');
  assert.ok(check && check.type === 'assertion' && check.passed === false);
  const outcome = events.at(-1)!;
  assert.ok(outcome.type === 'outcome' && !outcome.ok && outcome.error === 'one is not two (step steps[0] op=assert)');
});

test('loop exhaustion is reported as exhausted before the error', async () => {
  const events: RunEvent[] = [];
  const capsule = { steps: [{ op: 'repeat_until', max_iterations: 2, steps: [{ op: 'set', name: 'x', value: 1 }], until: { eq: [{ literal: 1 }, { literal: 2 }] } }, { op: 'return', value: 1 }] };
  await assert.rejects(executeProcedure({ capsule, onEvent: e => { events.push(e); } }), /exhausted/);
  const loop = events.find(e => e.type === 'loop');
  assert.ok(loop && loop.type === 'loop' && loop.exhausted && loop.iterations === 2);
});

test('exceptions and rejected promises from the listener never change execution', async () => {
  const { registry } = countingRegistry();
  const baseline = await executeProcedure({ capsule: inventoryProcedure(10), input: { category: 'fire' }, registry });
  const throwing = await executeProcedure({ capsule: inventoryProcedure(10), input: { category: 'fire' }, registry: countingRegistry().registry, onEvent: () => { throw new Error('observer failed'); } });
  const rejecting = await executeProcedure({ capsule: inventoryProcedure(10), input: { category: 'fire' }, registry: countingRegistry().registry, onEvent: (() => Promise.reject(new Error('async observer failed'))) as never });
  assert.deepEqual(throwing, baseline);
  assert.deepEqual(rejecting, baseline);
  // A failing run still fails with the original error when the observer also fails.
  await assert.rejects(executeProcedure({ capsule: { steps: [{ op: 'eval' }] }, onEvent: () => { throw new Error('observer failed'); } }), /Unknown DSL operation/);
});

test('mutating an event copy does not alter results seen by later steps', async () => {
  const { registry } = countingRegistry();
  const baseline = await executeProcedure({ capsule: inventoryProcedure(10), input: { category: 'fire' }, registry });
  const tampered = await executeProcedure({
    capsule: inventoryProcedure(10),
    input: { category: 'fire' },
    registry: countingRegistry().registry,
    onEvent: e => { if (e.type === 'call') { (e.result as { data?: unknown[] }).data?.splice(0); if (e.params) (e.params as Record<string, unknown>).cursor = 'x'; } }
  });
  assert.deepEqual(tampered.result, baseline.result);
});

test('params copy is bounded and digest still covers the full params', async () => {
  const events: RunEvent[] = [];
  const capsule = { steps: [{ op: 'call', operation_id: 'echo', params: { literal: { blob: 'x'.repeat(10000) } }, save_as: 'r' }, { op: 'return', value: { literal: 1 } }] };
  await executeProcedure({ capsule, registry: { echo: () => 1 }, onEvent: e => { events.push(e); } });
  const call = events.find(e => e.type === 'call');
  assert.ok(call && call.type === 'call');
  assert.equal(call.params, null);
  assert.equal(call.params_truncated, true);
  assert.match(call.params_digest, /^[0-9a-f]{64}$/);
});

test('recordRun returns a JSON-serializable trace with versions, digests, events and totals', async () => {
  const { run } = await recorded();
  assert.ok(run.ok);
  const trace = JSON.parse(JSON.stringify(run.trace)) as RunTrace;
  assert.deepEqual(trace, run.trace);
  assert.equal(trace.versions.runtime, 'runtime-0.1');
  assert.equal(trace.versions.dsl, 'dsl/0.1');
  assert.equal(trace.meta.run_id, 'run-1');
  assert.match(trace.inputs_digest, /^[0-9a-f]{64}$/);
  assert.match(trace.procedure_digest, /^[0-9a-f]{64}$/);
  assert.equal(trace.totals.calls, 4);
  assert.equal(trace.responses.length, 4);
  assert.deepEqual(trace.responses.map(r => r.call_index), [0, 1, 2, 3]);
  assert.ok(trace.events.every(e => e.type !== 'call' || !('result' in e)));
  assert.equal(trace.outcome.ok, true);
  assert.equal(verifyTrace(trace), true);
  assert.equal(verifyTrace({ ...trace, totals: { ...trace.totals, calls: 99 } }), false);
});

test('replay reproduces the result digest with zero real connector calls', async () => {
  const { run, counter } = await recorded();
  assert.ok(run.ok);
  assert.equal(counter.calls, 4);
  const report = await replay(run.trace, inventoryProcedure(10));
  assert.equal(report.match, true);
  assert.equal(report.replayable, true);
  assert.equal(report.real_connector_calls, 0);
  assert.equal(report.replayed_calls, 4);
  assert.equal(report.replayed_result_digest, report.recorded_result_digest);
  assert.equal(report.procedure_changed, false);
  assert.deepEqual(report.divergences, []);
  // Replay has no way to reach the original connector.
  assert.equal(counter.calls, 4);
});

test('replay survives a JSON round trip of the trace', async () => {
  const { run } = await recorded();
  const stored = JSON.parse(JSON.stringify(run.trace)) as RunTrace;
  assert.equal((await replay(stored, inventoryProcedure(10))).match, true);
});

test('divergent call order is reported, not hidden', async () => {
  const { run } = await recorded();
  const swapped: Procedure = {
    steps: [
      { op: 'call', operation_id: 'inventory.filter', params: { object: { rows: { literal: [] }, category: { ref: ['input', 'category'] } } }, save_as: 'selected' },
      { op: 'return', value: { ref: ['results', 'selected'] } }
    ]
  };
  const report = await replay(run.trace, swapped);
  assert.equal(report.match, false);
  assert.equal(report.procedure_changed, true);
  assert.equal(report.divergences[0]!.kind, 'operation');
  assert.equal(report.divergences[0]!.expected, 'inventory.list');
  assert.equal(report.divergences[0]!.actual, 'inventory.filter');
});

test('divergent params are reported', async () => {
  const { run } = await recorded();
  const other = structuredClone(inventoryProcedure(10));
  const loop = other.steps[2]!;
  loop.steps![0]!.params = { object: { cursor: { literal: 'bogus' } } };
  const report = await replay(run.trace, other);
  assert.equal(report.match, false);
  assert.equal(report.divergences[0]!.kind, 'params');
  assert.equal(report.divergences[0]!.call_index, 0);
});

test('fewer calls than recorded and extra calls are reported', async () => {
  const { run } = await recorded();
  const short: Procedure = { steps: [{ op: 'call', operation_id: 'inventory.list', params: { object: { cursor: { literal: null } } }, save_as: 'page' }, { op: 'return', value: { ref: ['results', 'page'] } }] };
  const missing = await replay(run.trace, short);
  assert.equal(missing.match, false);
  assert.ok(missing.divergences.some(d => d.kind === 'missing_call' || d.kind === 'params'));
  const extra = await replay(run.trace, inventoryProcedure(10).steps.length ? { steps: [...inventoryProcedure(10).steps.slice(0, -1), { op: 'call', operation_id: 'inventory.filter', params: { object: { rows: { literal: [] }, category: { literal: 'x' } } }, save_as: 'again' }, { op: 'return', value: { ref: ['results', 'again'] } }] } : short);
  assert.equal(extra.match, false);
  assert.ok(extra.divergences.length > 0);
});

test('a same-call procedure that returns something else is a result divergence', async () => {
  const { run } = await recorded();
  const changed = structuredClone(inventoryProcedure(10));
  changed.steps[changed.steps.length - 1] = { op: 'return', value: { ref: ['state', 'rows'] } };
  const report = await replay(run.trace, changed);
  assert.equal(report.match, false);
  assert.equal(report.divergences[0]!.kind, 'result');
});

test('tampered trace is not replayed', async () => {
  const { run } = await recorded();
  const forged = structuredClone(run.trace);
  forged.responses[0]!.result = { data: [], next_cursor: null, version: 'v1' };
  const report = await replay(forged, inventoryProcedure(10));
  assert.equal(report.match, false);
  assert.equal(report.replayable, false);
  assert.equal(report.divergences[0]!.kind, 'integrity');
});

test('failed runs produce a diagnostic trace that replays to the same error', async () => {
  const procedure = inventoryProcedure(1);
  const { registry } = countingRegistry();
  const run = await recordRun({ procedure, input: { category: 'fire' }, registry, meta: meta() });
  assert.equal(run.ok, false);
  assert.match(run.ok ? '' : run.error, /exhausted/);
  assert.equal(run.trace.outcome.ok, false);
  const report = await replay(run.trace, procedure);
  assert.equal(report.match, true);
});

test('validation failures before the first step are recorded without throwing', async () => {
  const run = await recordRun({ procedure: { steps: [{ op: 'call', operation_id: 'shell.exec', params: { literal: {} }, save_as: 'x' }] }, registry: {}, meta: meta() });
  assert.equal(run.ok, false);
  assert.match(run.ok ? '' : run.error, /allowlisted/);
  assert.equal(run.trace.totals.calls, 0);
});

test('connector errors are recorded and replayed', async () => {
  const procedure: Procedure = { steps: [{ op: 'call', operation_id: 'flaky', save_as: 'x' }, { op: 'return', value: { ref: ['results', 'x'] } }] };
  const run = await recordRun({ procedure, registry: { flaky: () => { throw new Error('upstream 503'); } }, meta: meta() });
  assert.equal(run.ok, false);
  assert.equal(run.trace.responses[0]!.ok, false);
  const report = await replay(run.trace, procedure);
  assert.equal(report.match, true);
  assert.equal(report.real_connector_calls, 0);
});

test('recorded responses and events are bounded and oversized recordings are not replayable', async () => {
  const procedure: Procedure = { steps: [{ op: 'call', operation_id: 'big', save_as: 'x' }, { op: 'return', value: { literal: 1 } }] };
  const registry = { big: () => ({ blob: 'y'.repeat(5000) }) };
  const run = await recordRun({ procedure, registry, meta: meta(), recording: { maxResponseBytes: 1000 } });
  assert.equal(run.ok, true);
  assert.equal(run.trace.responses[0]!.truncated, true);
  assert.equal(run.trace.responses[0]!.result, null);
  assert.equal(run.trace.totals.response_bytes, 0);
  const report = await replay(run.trace, procedure);
  assert.equal(report.replayable, false);
  assert.equal(report.divergences[0]!.kind, 'not_replayable');
  const capped = await recordRun({ procedure: inventoryProcedure(10), input: { category: 'fire' }, registry: countingRegistry().registry, meta: meta(), recording: { maxEvents: 5 } });
  assert.equal(capped.trace.events.length, 5);
  assert.equal(capped.trace.events_truncated, true);
  assert.ok(capped.trace.totals.events_total > 5);
  assert.equal((await replay(capped.trace, inventoryProcedure(10))).replayable, false);
});

test('meta and input are validated', async () => {
  const procedure = inventoryProcedure(2);
  await assert.rejects(recordRun({ procedure, registry: {}, meta: { ...meta(), run_id: '' } }), /meta\.run_id/);
  await assert.rejects(recordRun({ procedure, registry: {}, meta: { ...meta(), environment: { bad: undefined } as never } }), /JSON/);
  await assert.rejects(recordRun({ procedure, registry: {}, input: { bad: NaN } as never, meta: meta() }), /JSON/);
});

test('procedure digest ignores commentary and key order but not behaviour', () => {
  const a: Procedure = { steps: [{ op: 'assert', test: { exists: { ref: ['input', 'x'] } }, message: 'first wording' }, { op: 'return', value: { literal: 1 } }] };
  const b: Procedure = { steps: [{ message: 'other wording', test: { exists: { ref: ['input', 'x'] } }, op: 'assert' }, { value: { literal: 1 }, op: 'return' }] };
  const c: Procedure = { steps: [{ op: 'assert', test: { exists: { ref: ['input', 'y'] } } }, { op: 'return', value: { literal: 1 } }] };
  assert.equal(procedureDigest(a), procedureDigest(b));
  assert.notEqual(procedureDigest(a), procedureDigest(c));
  assert.deepEqual(operationsOf(inventoryProcedure(3)), ['inventory.list', 'inventory.filter']);
});
