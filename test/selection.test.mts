import test from 'node:test';
import assert from 'node:assert/strict';
import type { Capsule } from '../src/memory.mts';
import { selectAction, type Candidate, type Economics, type TaskContext } from '../src/selection.mts';

const NOW = new Date('2026-06-01T00:00:00.000Z');

function capsuleOf(id: string, version: number, overrides: Record<string, unknown> = {}): Capsule {
  // Selection never verifies signatures; the integrity block is a placeholder.
  return {
    capsule_id: id,
    version,
    kind: 'procedure',
    scope: { tenant: 'tenant-a', collective: 'team-a' },
    environment: {
      domain: 'inventory',
      contract_digest: 'digest-1',
      contract_version: 'v1',
      runner_fingerprint: 'runner-1',
      capability_fingerprint: 'read-only',
    },
    applicability: { domain: 'inventory', read_write_class: 'read' },
    validity: { expires_at: '2027-01-01T00:00:00.000Z' },
    procedure: { steps: [{ op: 'return', value: { literal: [] } }] },
    integrity: { algorithm: 'Ed25519-SHA256', key_id: 'k', digest: 'd', signature: 's' },
    ...overrides,
  } as Capsule;
}

function candidate(id: string, overrides: Partial<Candidate> = {}, version = 1): Candidate {
  return {
    capsule: capsuleOf(id, version),
    state: 'published',
    evidence: { self_reported: 1, reproduced: 1, heldout: 0, independent_operator: 0 },
    independentLines: 0,
    unresolvedConflict: false,
    rights: { use: true, share: true },
    description: 'list inventory items by category with pagination',
    ...overrides,
  };
}

const task = (overrides: Partial<TaskContext> = {}): TaskContext => ({
  access: { tenant: 'tenant-a', collective: 'team-a' },
  purpose: 'inventory-report',
  environment: {
    domain: 'inventory',
    contract_digest: 'digest-1',
    contract_version: 'v1',
    runner_fingerprint: 'runner-1',
    capability_fingerprint: 'read-only',
    read_write_class: 'read',
  },
  query: 'list inventory items by category',
  impact: 'low',
  now: NOW,
  ...overrides,
});

const economics = (overrides: Partial<Economics> = {}): Economics => ({
  exploreCostEstimate: 100,
  revalidateCostEstimate: 10,
  purchase: { available: false, maxCost: null, payloadPublicSafe: true },
  budgetRemaining: 1000,
  killSwitch: false,
  ...overrides,
});

const buyable = (overrides: Partial<Economics['purchase']> = {}): Economics['purchase'] => ({
  available: true,
  maxCost: 50,
  payloadPublicSafe: true,
  ...overrides,
});

test('reuse: published, applicable, reproduced and conflict free', () => {
  const result = selectAction([candidate('cap-1')], task(), economics());
  assert.equal(result.action, 'reuse');
  assert.deepEqual(result.capsule, { capsule_id: 'cap-1', version: 1 });
  assert.ok(result.reasons.includes('published-applicable'));
  assert.deepEqual(
    result.stages.map(s => s.stage),
    ['authorization', 'exact-filters', 'lexical-ranking', 'evidence-quality', 'cost-estimation', 'decision'],
  );
});

test('revalidate: contract digest or version drift', () => {
  const drifted = candidate('cap-1', {
    capsule: capsuleOf('cap-1', 1, {
      environment: {
        domain: 'inventory',
        contract_digest: 'digest-0',
        contract_version: 'v0',
        runner_fingerprint: 'runner-1',
        capability_fingerprint: 'read-only',
      },
    }),
  });
  const result = selectAction([drifted], task(), economics());
  assert.equal(result.action, 'revalidate');
  assert.deepEqual(result.capsule, { capsule_id: 'cap-1', version: 1 });
  assert.ok(result.reasons.includes('contract-mismatch'));
  assert.deepEqual(result.ranked, []);
});

test('revalidate: stale, disputed and expired capsules, never reuse', () => {
  for (const state of ['stale', 'disputed'] as const) {
    const result = selectAction([candidate('cap-1', { state })], task(), economics());
    assert.equal(result.action, 'revalidate');
    assert.ok(result.reasons.includes(state));
  }
  const expired = candidate('cap-1', {
    capsule: capsuleOf('cap-1', 1, { validity: { expires_at: '2026-01-01T00:00:00.000Z' } }),
  });
  const result = selectAction([expired], task(), economics());
  assert.equal(result.action, 'revalidate');
  assert.ok(result.reasons.includes('expired'));
  assert.equal(result.ranked.length, 0);
});

test('revalidate is skipped when its known cost exceeds the budget', () => {
  const result = selectAction([candidate('cap-1', { state: 'stale' })], task(), economics({ budgetRemaining: 5 }));
  assert.equal(result.action, 'abstain');
  assert.ok(result.reasons.includes('revalidation-over-budget'));
});

test('buy: no usable knowledge, known cost within budget, public-safe payload', () => {
  const result = selectAction([], task(), economics({ purchase: buyable() }));
  assert.equal(result.action, 'buy');
  assert.equal(result.capsule, undefined);
  assert.equal(result.costs.buy, 50);
});

test('explore: no usable knowledge, buying unavailable, cost known and affordable', () => {
  const result = selectAction([], task(), economics());
  assert.equal(result.action, 'explore');
  assert.ok(result.reasons.includes('no-usable-knowledge'));
});

test('abstain: exploration cost unknown or over budget, always with a reason', () => {
  const unknown = selectAction([], task(), economics({ exploreCostEstimate: null }));
  assert.equal(unknown.action, 'abstain');
  assert.deepEqual(unknown.reasons.slice(-1), ['explore-cost-unknown']);
  const over = selectAction([], task(), economics({ budgetRemaining: 10 }));
  assert.equal(over.action, 'abstain');
  assert.deepEqual(over.reasons.slice(-1), ['explore-over-budget']);
});

test('incompatible version is excluded even with a perfect text match', () => {
  const incompatible = candidate('cap-text', {
    description: 'list inventory items by category',
    capsule: capsuleOf('cap-text', 1, {
      environment: {
        domain: 'inventory',
        contract_digest: 'digest-2',
        contract_version: 'v2',
        runner_fingerprint: 'runner-1',
        capability_fingerprint: 'read-only',
      },
    }),
  });
  const compatible = candidate('cap-plain', { description: 'unrelated words only' });
  const result = selectAction([incompatible, compatible], task(), economics());
  assert.equal(result.action, 'reuse');
  assert.deepEqual(result.capsule, { capsule_id: 'cap-plain', version: 1 });
  assert.deepEqual(result.ranked.map(r => r.capsule_id), ['cap-plain']);
  assert.deepEqual(result.revalidation.map(r => r.capsule_id), ['cap-text']);
  const lexical = result.stages.find(s => s.stage === 'lexical-ranking');
  assert.ok(lexical && lexical.notes.every(note => !note.startsWith('cap-text')));
});

test('hard mismatches are removed with reasons: domain, runner, capability, class, rights', () => {
  const env = (patch: Record<string, string>): Record<string, unknown> => ({
    environment: {
      domain: 'inventory',
      contract_digest: 'digest-1',
      contract_version: 'v1',
      runner_fingerprint: 'runner-1',
      capability_fingerprint: 'read-only',
      ...patch,
    },
  });
  const cases = [
    candidate('wrong-domain', { capsule: capsuleOf('wrong-domain', 1, env({ domain: 'billing' })) }),
    candidate('wrong-runner', { capsule: capsuleOf('wrong-runner', 1, env({ runner_fingerprint: 'runner-9' })) }),
    candidate('wrong-cap', { capsule: capsuleOf('wrong-cap', 1, env({ capability_fingerprint: 'read-write' })) }),
    candidate('wrong-class', {
      capsule: capsuleOf('wrong-class', 1, { applicability: { domain: 'inventory', read_write_class: 'write' } }),
    }),
    candidate('no-rights', { rights: { use: false, share: true } }),
  ];
  const result = selectAction(cases, task(), economics());
  assert.equal(result.action, 'explore');
  const filters = result.stages.find(s => s.stage === 'exact-filters');
  assert.equal(filters?.removed.length, 5);
  assert.deepEqual(filters?.removed.find(r => r.capsule_id === 'no-rights')?.reasons, ['rights-use-denied']);
  assert.deepEqual(result.revalidation, []);
});

test('cross-tenant and cross-collective candidates are hidden and never named', () => {
  const foreignTenant = candidate('secret-tenant-cap', {
    capsule: capsuleOf('secret-tenant-cap', 1, { scope: { tenant: 'tenant-b', collective: 'team-a' } }),
  });
  const foreignCollective = candidate('secret-collective-cap', {
    capsule: capsuleOf('secret-collective-cap', 1, { scope: { tenant: 'tenant-a', collective: 'team-z' } }),
  });
  const wrongPurpose = candidate('secret-purpose-cap', {
    capsule: capsuleOf('secret-purpose-cap', 1, {
      scope: { tenant: 'tenant-a', collective: 'team-a', allowed_purposes: ['audit'] },
    }),
  });
  const result = selectAction([foreignTenant, foreignCollective, wrongPurpose], task(), economics());
  assert.equal(result.hiddenCount, 3);
  assert.equal(result.stages[0]?.hidden, 3);
  assert.equal(result.action, 'explore');
  assert.equal(JSON.stringify(result).includes('secret-'), false);
});

test('revoked and superseded capsules are never selected', () => {
  for (const state of ['revoked', 'superseded'] as const) {
    const result = selectAction([candidate('cap-1', { state })], task(), economics());
    assert.equal(result.action, 'explore');
    assert.equal(result.capsule, undefined);
    assert.deepEqual(result.revalidation, []);
    const removed = result.stages.find(s => s.stage === 'exact-filters')?.removed[0];
    assert.deepEqual(removed?.reasons, [state]);
  }
  // Unpublished lifecycle states are not reusable either.
  for (const state of ['candidate', 'quarantined', 'tested'] as const) {
    assert.equal(selectAction([candidate('cap-1', { state })], task(), economics()).action, 'explore');
  }
});

test('self-reported-only evidence is not reusable', () => {
  const selfOnly = candidate('cap-1', { evidence: { self_reported: 5, reproduced: 0, heldout: 0, independent_operator: 0 } });
  const result = selectAction([selfOnly], task(), economics());
  assert.equal(result.action, 'explore');
  assert.equal(result.ranked[0]?.usable, false);
  assert.deepEqual(result.ranked[0]?.blockers, ['self-reported-only']);
  const evidence = result.stages.find(s => s.stage === 'evidence-quality');
  assert.deepEqual(evidence?.removed[0]?.reasons, ['self-reported-only']);
});

test('unresolved conflict blocks reuse and routes to revalidation', () => {
  const conflicted = candidate('cap-1', { unresolvedConflict: true });
  const result = selectAction([conflicted], task(), economics());
  assert.equal(result.action, 'revalidate');
  assert.ok(result.reasons.includes('unresolved-conflict'));
  const high = selectAction([conflicted], task({ impact: 'high' }), economics());
  assert.equal(high.action, 'abstain');
});

test('unknown purchase cost does not buy and requires approval', () => {
  const result = selectAction([], task(), economics({ purchase: buyable({ maxCost: null }) }));
  assert.equal(result.action, 'abstain');
  assert.ok(result.reasons.includes('approval-required'));
});

test('kill switch, unsafe payload and insufficient budget block buying', () => {
  const noExplore = { exploreCostEstimate: null };
  const kill = selectAction([], task(), economics({ ...noExplore, killSwitch: true, purchase: buyable() }));
  assert.equal(kill.action, 'abstain');
  assert.ok(kill.reasons.includes('kill-switch'));
  const unsafe = selectAction([], task(), economics({ ...noExplore, purchase: buyable({ payloadPublicSafe: false }) }));
  assert.equal(unsafe.action, 'abstain');
  assert.ok(unsafe.reasons.includes('payload-not-public-safe'));
  const poor = selectAction([], task(), economics({ ...noExplore, budgetRemaining: 49, purchase: buyable() }));
  assert.equal(poor.action, 'abstain');
  assert.ok(poor.reasons.includes('purchase-over-budget'));
  // With exploration affordable, a blocked purchase falls back to explore.
  const fallback = selectAction([], task(), economics({ killSwitch: true, purchase: buyable() }));
  assert.equal(fallback.action, 'explore');
  assert.ok(fallback.reasons.length > 0);
});

test('high impact with a stale or expired capsule abstains instead of revalidating', () => {
  const stale = selectAction([candidate('cap-1', { state: 'stale' })], task({ impact: 'high' }), economics());
  assert.equal(stale.action, 'abstain');
  assert.equal(stale.capsule, undefined);
  assert.ok(stale.reasons.includes('high-impact-requires-fresh-verification'));
  const expired = candidate('cap-2', { capsule: capsuleOf('cap-2', 1, { validity: { expires_at: '2020-01-01T00:00:00.000Z' } }) });
  const result = selectAction([expired], task({ impact: 'high' }), economics({ purchase: buyable() }));
  assert.equal(result.action, 'abstain');
  assert.ok(result.reasons.includes('expired'));
});

test('expired capsule leads to revalidate, judged against the supplied clock', () => {
  const soon = candidate('cap-1', { capsule: capsuleOf('cap-1', 1, { validity: { expires_at: '2026-07-01T00:00:00.000Z' } }) });
  assert.equal(selectAction([soon], task(), economics()).action, 'reuse');
  const later = task({ now: new Date('2026-08-01T00:00:00.000Z') });
  const result = selectAction([soon], later, economics());
  assert.equal(result.action, 'revalidate');
  assert.ok(result.reasons.includes('expired'));
});

test('ordering prefers evidence, then independent lines, then text, then id and version', () => {
  const heldout = candidate('cap-b', {
    evidence: { self_reported: 0, reproduced: 1, heldout: 2, independent_operator: 0 },
    description: 'nothing relevant',
  });
  const independent = candidate('cap-c', {
    evidence: { self_reported: 0, reproduced: 1, heldout: 0, independent_operator: 1 },
    description: 'nothing relevant',
  });
  const reproducedBest = candidate('cap-a', { description: 'list inventory items by category' });
  const lines = candidate('cap-d', {
    evidence: { self_reported: 0, reproduced: 1, heldout: 2, independent_operator: 0 },
    independentLines: 3,
    description: 'nothing relevant',
  });
  const result = selectAction([reproducedBest, heldout, independent, lines], task(), economics());
  assert.deepEqual(result.ranked.map(r => r.capsule_id), ['cap-c', 'cap-d', 'cap-b', 'cap-a']);
  assert.equal(result.action, 'reuse');
  assert.equal(result.capsule?.capsule_id, 'cap-c');
});

test('ties break by capsule id then version and are input-order independent', () => {
  const one = candidate('cap-x', {}, 2);
  const two = candidate('cap-x', {}, 1);
  const three = candidate('cap-a', {}, 5);
  const forward = selectAction([one, two, three], task(), economics());
  const backward = selectAction([three, two, one], task(), economics());
  const order = (r: typeof forward): string[] => r.ranked.map(e => `${e.capsule_id}@${e.version}`);
  assert.deepEqual(order(forward), ['cap-a@5', 'cap-x@1', 'cap-x@2']);
  assert.deepEqual(order(backward), order(forward));
  assert.deepEqual(forward, backward);
});

test('inputs are validated with stable messages', () => {
  assert.throws(() => selectAction([{} as Candidate], task(), economics()), /Invalid candidate/);
  assert.throws(() => selectAction([], task({ purpose: '' }), economics()), /Invalid task/);
  assert.throws(() => selectAction([], task(), economics({ budgetRemaining: -1 })), /Invalid economics/);
  assert.throws(() => selectAction([], task(), economics({ exploreCostEstimate: 1.5 })), /Invalid economics/);
  const bad = candidate('cap-1', { evidence: { self_reported: -1, reproduced: 0, heldout: 0, independent_operator: 0 } });
  assert.throws(() => selectAction([bad], task(), economics()), /Invalid candidate/);
});
