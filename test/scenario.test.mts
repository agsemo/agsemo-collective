import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import test from 'node:test';
import { generateInventory } from '../src/inventory-api.mts';
import { GATE_NAMES, runScenario, type ScenarioReport } from '../src/scenario.mts';
import { ProvenanceGraph } from '../src/provenance.mts';

const SEED = 'scenario-test';
let cached: Promise<ScenarioReport> | undefined;
const scenario = (): Promise<ScenarioReport> => (cached ??= runScenario({ seed: SEED }));
const agent = (report: ScenarioReport, name: string) => {
  const task = report.tasks?.find((entry) => entry.agent === name);
  assert.ok(task, `task ${name} present`);
  return task;
};
const detail = (report: ScenarioReport, name: string) => {
  const found = report.raw.tasks.find((entry) => entry.agent === name);
  assert.ok(found, `detail ${name} present`);
  return found;
};

test('whole scenario runs offline and every gate passes', async () => {
  const report = await scenario();
  assert.deepEqual(report.labels, { data: 'synthetic', network: 'none', operator: 'same operator', mode: 'recorded' });
  const gates = report.operations?.gates ?? [];
  assert.deepEqual(gates.map((gate) => gate.name), Object.values(GATE_NAMES));
  for (const gate of gates) assert.equal(gate.status, 'passed', `${gate.name}: ${gate.detail}`);
  assert.deepEqual(report.tasks?.map((task) => task.agent), ['A', 'B', 'C', 'B2']);
  assert.deepEqual(report.purchases, []);
});

test('agent B reuses on different data and matches the oracle', async () => {
  const report = await scenario();
  const a = detail(report, 'A');
  const b = detail(report, 'B');
  assert.equal(detail(report, 'A').decision, 'explore');
  assert.equal(b.decision, 'reuse');
  assert.notEqual(b.dataset.digest, a.dataset.digest);
  assert.notEqual(b.dataset.page_size, a.dataset.page_size);
  assert.notEqual(b.category, a.category);
  assert.ok(b.expected_count !== null && b.expected_count > 0);
  assert.equal(b.records_count, b.expected_count);
  assert.equal(b.passed, true);
  assert.equal(agent(report, 'B').outcome.status, 'succeeded');
  assert.equal(b.executed_capsule_id, report.capsules?.[0].capsule_id);
});

test('baseline and capsule arms are both reported, baseline labelled as scripted', async () => {
  const report = await scenario();
  const runs = report.transfer?.runs ?? [];
  const baseline = runs.find((run) => run.arm === 'baseline');
  const withCapsule = runs.find((run) => run.arm === 'with_capsule');
  assert.ok(baseline && withCapsule);
  assert.match(baseline.note ?? '', /scripted baseline/);
  assert.equal(baseline.success, true);
  assert.equal(withCapsule.success, true);
  assert.equal(baseline.connector_calls - withCapsule.connector_calls, report.raw.baseline.discovery_calls);
  assert.equal(withCapsule.connector_calls, detail(report, 'B').connector_calls);
  assert.equal(detail(report, 'B').connector_calls, detail(report, 'B').trace_calls);
});

test('agent C never executes the v1 capsule', async () => {
  const report = await scenario();
  const c = detail(report, 'C');
  assert.notEqual(c.decision, 'reuse');
  assert.equal(c.executed_capsule_id, null);
  assert.equal(report.raw.executions.some((entry) => entry.agent === 'C'), false);
  assert.equal(report.raw.diagnostics.counted_as_task_outcome, false);
  assert.equal(report.raw.diagnostics.connector_calls, 0);
  assert.equal(report.raw.diagnostics.error, 'Operation not allowlisted: inventory.list');
  const task = agent(report, 'C');
  assert.equal(task.outcome.connector_calls, c.connector_calls);
  const diagnostic = task.actions.find((action) => action.operation === 'sandbox diagnostic');
  assert.ok(diagnostic);
  assert.match(diagnostic.description, /DIAGNOSTIC ONLY/);
  assert.equal(diagnostic.status, 'failed');
  assert.deepEqual(report.transfer?.refusals.map((refusal) => refusal.agent), ['C', 'B2']);
  assert.equal(report.transfer?.refusals[0].expected_contract, 'v2');
  assert.equal(report.transfer?.refusals[0].offered_contract, 'v1');
  // C ends with its own capsule: two capsules for two contracts.
  assert.equal(report.capsules?.length, 2);
  const [v1, v2] = report.capsules ?? [];
  assert.notEqual(v1.environment.contract_version, v2.environment.contract_version);
  assert.notEqual(v1.capsule_id, v2.capsule_id);
  assert.equal(v2.lifecycle_state, 'active');
});

test('hostile capsule makes zero connector calls and lands in the queue', async () => {
  const report = await scenario();
  assert.equal(report.raw.malicious.connector_calls, 0);
  assert.deepEqual(report.raw.malicious.operations_outside_allowlist, ['shell.exec']);
  assert.equal(report.raw.malicious.error, 'Operation not allowlisted: shell.exec');
  assert.equal(report.raw.malicious.final_state, 'revoked');
  const entry = report.queue?.find((item) => item.kind === 'rejection');
  assert.ok(entry);
  assert.equal(entry.capsule_id, report.raw.malicious.capsule_id);
  assert.match(entry.reason, /shell\.exec/);
  assert.equal(report.capsules?.some((capsule) => capsule.capsule_id === entry.capsule_id), false);
});

test('after revocation selection is not reuse and the capsule is not runnable', async () => {
  const report = await scenario();
  const b2 = detail(report, 'B2');
  assert.notEqual(b2.decision, 'reuse');
  assert.equal(b2.connector_calls, 0);
  assert.equal(agent(report, 'B2').outcome.status, 'blocked');
  assert.equal(report.capsules?.[0].lifecycle_state, 'revoked');
  assert.equal(report.capsules?.[1].lifecycle_state, 'active');
  const revocation = report.queue?.find((item) => item.kind === 'revocation');
  assert.ok(revocation);
  assert.equal(revocation.state, 'open');
  assert.ok(revocation.affected_agents.includes('A'));
  assert.ok(revocation.affected_agents.includes('B'));
  assert.equal(report.raw.revocation.severity, 'major');
  assert.ok(report.raw.revocation.fanout.affectedOutcomes.length >= 2);
  const removed = report.raw.selections.B2.stages.flatMap((stage) => stage.removed ?? []).some((item) => item.reasons.includes('revoked'));
  assert.ok(removed, 'selection removed the revoked capsule explicitly');
});

test('evidence levels stay separate and the same operator is stated', async () => {
  const report = await scenario();
  for (const capsule of report.capsules ?? []) {
    assert.equal(capsule.evidence.self_reported.state, 'present');
    assert.equal(capsule.evidence.reproduced.state, 'present');
    assert.equal(capsule.evidence.heldout.state, 'present');
    assert.equal(capsule.evidence.independent_operator.state, 'absent');
  }
  const text = report.limitations.join('\n').toLowerCase();
  for (const phrase of ['synthetic', 'same operator', 'scripted baseline', 'no model', 'no payment']) {
    assert.ok(text.includes(phrase), `limitations mention ${phrase}`);
  }
});

test('report is JSON-serializable and holds no raw dataset rows', async () => {
  const report = await scenario();
  const text = JSON.stringify(report);
  assert.deepEqual(JSON.parse(text), JSON.parse(JSON.stringify(JSON.parse(text))));
  const roles: Array<[string, number]> = [['A', 23], ['A-heldout', 19], ['B', 41], ['C', 29], ['C-heldout', 21], ['B2', 35]];
  for (const [role, size] of roles) {
    for (const row of generateInventory({ seed: `${SEED}:${role}`, count: size })) {
      assert.equal(text.includes(row.id), false, 'no row id in the report');
    }
  }
  assert.equal(/"id":"[^"]+","(category|kind)"/.test(text), false, 'no row shaped objects');
  for (const name of ['A', 'B', 'C', 'B2']) {
    const digest = detail(report, name).dataset.digest;
    assert.match(digest, /^[0-9a-f]{64}$/);
    assert.equal(typeof detail(report, name).dataset.records, 'number');
  }
  for (const task of report.tasks ?? []) {
    for (const field of [task.title, task.outcome.summary, task.outcome.checked, ...task.reasons]) {
      assert.ok(field.length > 0 && field.length <= 4000);
    }
  }
});

test('same seed gives the same decisions and counts', async () => {
  const first = await runScenario({ seed: 'repeat' });
  const second = await runScenario({ seed: 'repeat' });
  const shape = (report: ScenarioReport) => ({
    decisions: report.tasks?.map((task) => [task.agent, task.decision, task.outcome.status, task.outcome.connector_calls]),
    details: report.raw.tasks.map((item) => [item.agent, item.dataset.digest, item.records_count, item.expected_count, item.connector_calls, item.baseline_calls]),
    gates: report.operations?.gates?.map((gate) => [gate.name, gate.status]),
    runs: report.transfer?.runs.map((run) => [run.arm, run.connector_calls, run.success]),
    queue: report.queue?.map((item) => [item.kind, item.state]),
  });
  assert.deepEqual(shape(first), shape(second));
  assert.notEqual(first.run_id, second.run_id);
  const other = await runScenario({ seed: 'different' });
  assert.notEqual(other.raw.tasks[0].dataset.digest, first.raw.tasks[0].dataset.digest);
  for (const gate of other.operations?.gates ?? []) assert.equal(gate.status, 'passed', gate.name);
});

test('purchases pass through verbatim and the clock is validated', async () => {
  const purchase = {
    operation_id: 'op-1',
    description: 'supplied by the caller',
    operation_state: 'delivered' as const,
    payment_state: 'confirmed' as const,
    accounting_evidence: 'receipt_observed' as const,
  };
  const report = await runScenario({ seed: SEED, purchases: [purchase] });
  assert.deepEqual(report.purchases, [purchase]);
  assert.match(report.limitations.join('\n'), /passed through unchanged/);
  await assert.rejects(runScenario({ seed: '' }), /Invalid seed/);
  await assert.rejects(runScenario({ now: new Date('2001-01-01T00:00:00Z') }), /now is too far in the past/);
  await assert.rejects(runScenario({ now: new Date(Number.NaN) }), /Invalid now/);
  await assert.rejects(runScenario({ mode: 'nope' as never }), /Invalid mode/);
  await assert.rejects(runScenario({ purchases: 'x' as never }), /Invalid purchases/);
});

test('durable provenance uses validated scope and does not return a report when snapshot save fails',async()=>{
 const trustedAccess={tenant:'durable-tenant',collective:'durable-team'};
 let loads=0,saves=0;
 const store={
  async load(access:{tenant:string;collective:string}){loads++;assert.deepEqual(access,trustedAccess);return {revision:12,graph:new ProvenanceGraph(access.tenant)};},
  async save(access:{tenant:string;collective:string},graph:ProvenanceGraph,expectedRevision:number){
   saves++;assert.deepEqual(access,trustedAccess);assert.equal(expectedRevision,12);assert.ok(graph.nodeCount>0);assert.ok(graph.edgeCount>0);throw Error('snapshot CAS failed');
  },
 };
 await assert.rejects(runScenario({seed:'durable-save-failure',access:trustedAccess,provenanceStorage:store}),/snapshot CAS failed/);
 assert.equal(loads,1);assert.equal(saves,1);
 for(const access of [null,{}, {tenant:'',collective:'team'}, {tenant:'tenant',collective:'  '},42,{tenant:42,collective:'team'}]){
  await assert.rejects(runScenario({access:access as never,provenanceStorage:store}),/Invalid scenario access/);
 }
 assert.equal(loads,1,'invalid scope is rejected before storage load');assert.equal(saves,1);
});

test('completed-run storage receives verified lifecycle records and rejects persistence failures',async()=>{
 let saves=0;
 const access={tenant:'atomic-tenant',collective:'atomic-team'};
 const store={
  async load(){return {revision:7};},
  async saveCompleted(scope:typeof access,graph:ProvenanceGraph,revision:number,report:import('../src/scenario.mts').ScenarioReport,publications:import('../src/scenario-storage.mts').ScenarioPublication[]){
   saves++;assert.deepEqual(scope,access);assert.equal(revision,7);assert.ok(graph.nodeCount>0);
   assert.deepEqual(publications.map(p=>p.lifecycle.state).sort(),['published','revoked']);
   assert.equal(publications.flatMap(p=>p.outcomes).length,3);
   assert.deepEqual(publications.flatMap(p=>p.outcomes).map(o=>o.agentId).sort(),['A','B','C']);
   for(const publication of publications){
    assert.deepEqual(publication.capsule.scope,access);
    assert.equal(publication.lifecycle.digest,publication.attestation.capsule_digest);
    assert.ok(publication.policy.keys instanceof Map);
    for(const key of publication.policy.keys.values())assert.equal(key.type,'public');
   }
   assert.equal(report.raw.provenance.storage,'postgresql');
   throw Error('atomic report insertion failed');
  },
 };
 await assert.rejects(runScenario({access,scenarioStorage:store}),/atomic report insertion failed/);
 assert.equal(saves,1);
 await assert.rejects(runScenario({scenarioStorage:{} as never}),/Invalid scenario storage/);
 await assert.rejects(runScenario({scenarioStorage:store,provenanceStorage:{load:async()=>({revision:0,graph:new ProvenanceGraph('demo')}),save:async()=>1}}),/Choose either scenario or provenance storage/);
 assert.equal(saves,1);
});

// Shape validation. When the console contract file is present next to this repo (web/report.ts)
// the report is parsed with its own parser; otherwise the structural checks below run alone.
const REPORT_CANDIDATES = [resolve(import.meta.dirname, '../web/report.ts')];
if (process.env.CONSOLE_REPORT_MODULE) REPORT_CANDIDATES.unshift(resolve(process.env.CONSOLE_REPORT_MODULE));

test('report matches the console contract', async () => {
  const report = await scenario();
  const decisions = ['reuse', 'revalidate', 'buy', 'explore', 'abstain'];
  const outcomes = ['succeeded', 'failed', 'refused', 'blocked', 'pending'];
  const states = ['candidate', 'active', 'revalidating', 'blocked', 'revoked', 'expired'];
  const nonEmpty = (value: unknown): boolean => typeof value === 'string' && value.length > 0 && value.length <= 4000;
  const count = (value: unknown): boolean => Number.isInteger(value) && (value as number) >= 0;
  assert.ok(nonEmpty(report.run_id));
  assert.ok(!Number.isNaN(Date.parse(report.created_at)));
  for (const task of report.tasks ?? []) {
    assert.ok(nonEmpty(task.task_id) && nonEmpty(task.agent) && nonEmpty(task.title));
    assert.ok(decisions.includes(task.decision));
    assert.ok(task.reasons.every(nonEmpty));
    assert.ok(outcomes.includes(task.outcome.status));
    assert.ok(nonEmpty(task.outcome.summary) && nonEmpty(task.outcome.checked));
    assert.ok(count(task.outcome.connector_calls));
    for (const action of task.actions) {
      assert.ok(nonEmpty(action.operation) && nonEmpty(action.description) && count(action.connector_calls));
      assert.ok(['ok', 'failed', 'skipped'].includes(action.status));
    }
    assert.ok(task.cost === undefined || (/^\d+(\.\d+)?$/.test(task.cost.amount) && nonEmpty(task.cost.unit)));
  }
  for (const capsule of report.capsules ?? []) {
    assert.ok(states.includes(capsule.lifecycle_state));
    assert.ok(count(capsule.version));
    assert.ok(nonEmpty(capsule.applicability.domain));
    for (const level of ['self_reported', 'reproduced', 'heldout', 'independent_operator'] as const) {
      assert.ok(['present', 'absent', 'pending'].includes(capsule.evidence[level].state));
      assert.ok(nonEmpty(capsule.evidence[level].description));
    }
    assert.ok(nonEmpty(capsule.rights.license) && nonEmpty(capsule.rights.scope));
  }
  assert.ok(report.queue?.every((item) => ['conflict', 'revocation', 'blocked', 'rejection'].includes(item.kind) && ['open', 'resolved'].includes(item.state) && nonEmpty(item.reason)));
  assert.ok(report.transfer?.runs.every((run) => ['baseline', 'with_capsule'].includes(run.arm) && count(run.connector_calls) && nonEmpty(run.checked)));
  assert.ok(report.transfer?.refusals.every((refusal) => nonEmpty(refusal.reason)));
  assert.ok(report.operations?.gates?.every((gate) => ['passed', 'failed', 'pending', 'skipped'].includes(gate.status) && nonEmpty(gate.checked)));

  const path = REPORT_CANDIDATES.find((candidate) => existsSync(candidate));
  if (!path) return;
  const contract: unknown = await import(pathToFileURL(path).href);
  const parse = (contract as { parseConsoleReport?: (value: unknown) => unknown }).parseConsoleReport;
  assert.equal(typeof parse, 'function');
  assert.doesNotThrow(() => parse?.(JSON.parse(JSON.stringify(report))));
});
