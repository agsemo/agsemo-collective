import assert from 'node:assert/strict';
import test from 'node:test';
import {
  INSUFFICIENT_EVIDENCE,
  ProvenanceGraph,
  capsuleNodeId,
  type NodeInput,
} from '../src/provenance.mts';

function newGraph(options = {}) {
  return new ProvenanceGraph('tenant-a', options);
}

function source(graph: ProvenanceGraph, id: string, operator?: string) {
  return graph.addNode({ id, kind: 'source', ...(operator ? { operator } : {}) });
}

function capsule(graph: ProvenanceGraph, capsuleId: string, version = 1, extra: Partial<NodeInput> = {}) {
  return graph.addNode({ kind: 'capsule', capsuleId, version, ...extra });
}

function outcome(graph: ProvenanceGraph, id: string, extra: Partial<NodeInput> = {}) {
  return graph.addNode({ id, kind: 'outcome', result: 'positive', ...extra });
}

test('ten capsules copied from one unverified publication are one line, not ten confirmations', () => {
  const graph = newGraph();
  source(graph, 'blog-post');
  source(graph, 'own-experiment');
  const subject = capsule(graph, 'subject');
  graph.addEdge({ kind: 'derived_from', from: subject, to: 'own-experiment' });
  for (let i = 0; i < 10; i += 1) {
    const copy = capsule(graph, `copy-${i}`, 1, { operator: `op-${i}` });
    graph.addEdge({ kind: 'derived_from', from: copy, to: 'blog-post' });
    graph.addEdge({ kind: 'supports', from: copy, to: subject });
  }
  const evidence = graph.independentLines(subject);
  assert.equal(evidence.complete, true);
  assert.equal(evidence.lines.length, 1);
  assert.equal(evidence.lines[0]?.supportingNodes.length, 10);
  assert.deepEqual(evidence.lines[0]?.roots, ['blog-post']);
  assert.equal(evidence.independentCount, 1);
  // Ten different operators still trace to one publication.
  assert.equal(evidence.operators.length, 10);
  assert.equal(evidence.sameOperatorOnly, false);
});

test('ten outcomes derived from one source are one line', () => {
  const graph = newGraph();
  source(graph, 'paper');
  const subject = capsule(graph, 'subject');
  for (let i = 0; i < 10; i += 1) {
    const id = outcome(graph, `out-${i}`, { operator: 'op-a', inputDigest: `digest-${i}` });
    graph.addEdge({ kind: 'derived_from', from: id, to: 'paper' });
    graph.addEdge({ kind: 'supports', from: id, to: subject });
  }
  const evidence = graph.independentLines(subject);
  assert.equal(evidence.independentCount, 1);
  assert.equal(evidence.lines[0]?.observations, 10);
  assert.equal(evidence.sameOperatorOnly, true);
});

test('supporters that copy the capsule own origin do not count as confirmation', () => {
  const graph = newGraph();
  source(graph, 'origin');
  const subject = capsule(graph, 'subject');
  graph.addEdge({ kind: 'derived_from', from: subject, to: 'origin' });
  const copy = capsule(graph, 'copy');
  graph.addEdge({ kind: 'derived_from', from: copy, to: 'origin' });
  graph.addEdge({ kind: 'supports', from: copy, to: subject });
  const evidence = graph.independentLines(subject);
  assert.equal(evidence.lines.length, 1);
  assert.equal(evidence.lines[0]?.sharesSubjectRoot, true);
  assert.equal(evidence.independentCount, 0);
});

test('two genuinely independent roots and operators are two lines', () => {
  const graph = newGraph();
  source(graph, 'experiment-1');
  source(graph, 'experiment-2');
  const subject = capsule(graph, 'subject');
  const first = outcome(graph, 'o1', { operator: 'operator-a', inputDigest: 'd1' });
  const second = outcome(graph, 'o2', { operator: 'operator-b', inputDigest: 'd2' });
  graph.addEdge({ kind: 'derived_from', from: first, to: 'experiment-1' });
  graph.addEdge({ kind: 'derived_from', from: second, to: 'experiment-2' });
  graph.addEdge({ kind: 'supports', from: first, to: subject });
  graph.addEdge({ kind: 'supports', from: second, to: subject });
  const evidence = graph.independentLines(subject);
  assert.equal(evidence.independentCount, 2);
  assert.equal(evidence.sameOperatorOnly, false);
  assert.deepEqual(evidence.operators, ['operator-a', 'operator-b']);
  assert.deepEqual(evidence.lines.map(line => line.roots), [['experiment-1'], ['experiment-2']]);
});

test('lines sharing any root merge even when their root sets differ', () => {
  const graph = newGraph();
  for (const id of ['r1', 'r2', 'r3']) source(graph, id);
  const subject = capsule(graph, 'subject');
  const a = outcome(graph, 'a', { operator: 'x' });
  const b = outcome(graph, 'b', { operator: 'y' });
  const c = outcome(graph, 'c', { operator: 'z' });
  graph.addEdge({ kind: 'derived_from', from: a, to: 'r1' });
  graph.addEdge({ kind: 'derived_from', from: b, to: 'r1' });
  graph.addEdge({ kind: 'derived_from', from: b, to: 'r2' });
  graph.addEdge({ kind: 'derived_from', from: c, to: 'r2' });
  for (const id of [a, b, c]) graph.addEdge({ kind: 'supports', from: id, to: subject });
  const evidence = graph.independentLines(subject);
  assert.equal(evidence.lines.length, 1);
  assert.deepEqual(evidence.lines[0]?.roots, ['r1', 'r2']);
  assert.equal(evidence.independentCount, 1);
});

test('same operator on identical inputs collapses into one observation', () => {
  const graph = newGraph();
  const subject = capsule(graph, 'subject');
  for (let i = 0; i < 3; i += 1) {
    const id = outcome(graph, `rerun-${i}`, { operator: 'op-a', inputDigest: 'same-input' });
    graph.addEdge({ kind: 'supports', from: id, to: subject });
  }
  let evidence = graph.independentLines(subject);
  assert.equal(evidence.lines.length, 1);
  assert.equal(evidence.lines[0]?.observations, 1);
  assert.equal(evidence.lines[0]?.supportingNodes.length, 3);
  assert.equal(evidence.independentCount, 1);
  assert.equal(evidence.sameOperatorOnly, true);

  // A different operator on the same input is a separate observation.
  const other = outcome(graph, 'other-operator', { operator: 'op-b', inputDigest: 'same-input' });
  graph.addEdge({ kind: 'supports', from: other, to: subject });
  evidence = graph.independentLines(subject);
  assert.equal(evidence.independentCount, 2);
  assert.equal(evidence.sameOperatorOnly, false);
});

test('a capsule with no supporters has no independent lines', () => {
  const graph = newGraph();
  const subject = capsule(graph, 'lonely');
  const evidence = graph.independentLines(subject);
  assert.deepEqual(evidence.lines, []);
  assert.equal(evidence.independentCount, 0);
  assert.equal(evidence.sameOperatorOnly, false);
});

test('unknown operators never produce a same-operator claim', () => {
  const graph = newGraph();
  const subject = capsule(graph, 'subject');
  const id = outcome(graph, 'anonymous');
  graph.addEdge({ kind: 'supports', from: id, to: subject });
  assert.equal(graph.independentLines(subject).sameOperatorOnly, false);
});

test('cycles and self-loops in derived_from are rejected', () => {
  const graph = newGraph();
  const a = capsule(graph, 'a');
  const b = capsule(graph, 'b');
  const c = capsule(graph, 'c');
  graph.addEdge({ kind: 'derived_from', from: a, to: b });
  graph.addEdge({ kind: 'derived_from', from: b, to: c });
  assert.throws(() => graph.addEdge({ kind: 'derived_from', from: c, to: a }), /^Error: cycle$/);
  assert.throws(() => graph.addEdge({ kind: 'derived_from', from: a, to: a }), /^Error: self-loop$/);
  assert.throws(() => graph.addEdge({ kind: 'supports', from: a, to: a }), /^Error: self-loop$/);
  graph.addEdge({ kind: 'supersedes', from: b, to: a });
  assert.throws(() => graph.addEdge({ kind: 'supersedes', from: a, to: b }), /^Error: cycle$/);
  assert.equal(graph.edgeCount, 3);
});

test('node and edge validation rejects bad kinds, endpoints and duplicates', () => {
  const graph = newGraph();
  const s = source(graph, 's');
  const c = capsule(graph, 'c');
  const bad = outcome(graph, 'bad', { result: 'negative' });
  assert.throws(() => graph.addNode({ id: 'x', kind: 'bogus' as never }), /^Error: invalid node kind$/);
  assert.throws(() => graph.addNode({ id: 's', kind: 'source' }), /^Error: duplicate node$/);
  assert.throws(() => graph.addNode({ id: '', kind: 'source' }), /^Error: invalid node id$/);
  assert.throws(() => graph.addNode({ kind: 'capsule', capsuleId: 'c' }), /^Error: invalid capsule version$/);
  assert.throws(() => graph.addNode({ id: 'o', kind: 'outcome' }), /^Error: invalid outcome result$/);
  assert.throws(() => graph.addNode({ id: 'x', kind: 'source', result: 'positive' }), /^Error: invalid node attributes$/);
  assert.throws(() => graph.addEdge({ kind: 'nope' as never, from: c, to: s }), /^Error: invalid edge kind$/);
  assert.throws(() => graph.addEdge({ kind: 'derived_from', from: s, to: c }), /^Error: invalid edge endpoints$/);
  assert.throws(() => graph.addEdge({ kind: 'supports', from: c, to: s }), /^Error: invalid edge endpoints$/);
  assert.throws(() => graph.addEdge({ kind: 'supports', from: bad, to: c }), /^Error: outcome result mismatch$/);
  assert.throws(() => graph.addEdge({ kind: 'derived_from', from: c, to: 'missing' }), /^Error: unknown node$/);
  graph.addEdge({ kind: 'contradicts', from: bad, to: c });
  graph.addEdge({ kind: 'derived_from', from: c, to: s });
  graph.addEdge({ kind: 'derived_from', from: c, to: s });
  assert.equal(graph.edgeCount, 2);
});

test('nodes and edges from another tenant are rejected', () => {
  const graph = newGraph();
  const c = capsule(graph, 'c');
  const s = source(graph, 's');
  assert.throws(() => graph.addNode({ id: 'foreign', kind: 'source', tenant: 'tenant-b' }), /^Error: cross-tenant node$/);
  assert.throws(
    () => graph.addEdge({ kind: 'derived_from', from: c, to: s, tenant: 'tenant-b' }),
    /^Error: cross-tenant edge$/,
  );
  const rows = graph.toNodeRows();
  const foreignNodes = rows.map(row => ({ ...row, tenant_id: 'tenant-b' }));
  assert.throws(() => ProvenanceGraph.fromEdgeRows('tenant-a', [], foreignNodes), /^Error: cross-tenant node$/);
  graph.addEdge({ kind: 'derived_from', from: c, to: s });
  const foreignEdges = graph.toEdgeRows().map(row => ({ ...row, tenant_id: 'tenant-b' }));
  assert.throws(() => ProvenanceGraph.fromEdgeRows('tenant-a', foreignEdges, rows), /^Error: cross-tenant edge$/);
});

test('ancestry is bounded by depth on a long chain', () => {
  const graph = newGraph();
  let previous = source(graph, 'n0');
  for (let i = 1; i <= 100; i += 1) {
    const id = graph.addNode({ id: `n${i}`, kind: 'trace' });
    graph.addEdge({ kind: 'derived_from', from: id, to: previous });
    previous = id;
  }
  const limited = graph.ancestry('n100', { maxDepth: 10, maxNodes: 1000 });
  assert.equal(limited.complete, false);
  assert.equal(limited.reason, 'limit-exceeded');
  assert.equal(limited.limit, 'depth');
  assert.equal(limited.nodes.length, 10);
  assert.equal(limited.nodes.at(-1)?.depth, 10);

  const exact = graph.ancestry('n100', { maxDepth: 100, maxNodes: 1000 });
  assert.equal(exact.complete, true);
  assert.equal(exact.nodes.length, 100);

  const roots = graph.roots('n100', { maxDepth: 10 });
  assert.equal(roots.complete, false);
  assert.deepEqual(roots.roots, []);
  assert.deepEqual(graph.roots('n100', { maxDepth: 100 }), { roots: ['n0'], complete: true });
});

test('ancestry is bounded by node count on a wide fan', () => {
  const graph = newGraph();
  const child = capsule(graph, 'child');
  for (let i = 0; i < 50; i += 1) {
    source(graph, `s${i}`);
    graph.addEdge({ kind: 'derived_from', from: child, to: `s${i}` });
  }
  const limited = graph.ancestry(child, { maxNodes: 10 });
  assert.equal(limited.complete, false);
  assert.equal(limited.reason, 'limit-exceeded');
  assert.equal(limited.limit, 'nodes');
  assert.equal(limited.nodes.length, 10);
  assert.equal(graph.ancestry(child, { maxNodes: 50 }).complete, true);
  assert.equal(graph.roots(child).roots.length, 50);
});

test('traversal of a very deep chain uses no recursion', () => {
  const graph = newGraph({ maxGraphNodes: 50_000 });
  let previous = source(graph, 'n0');
  for (let i = 1; i <= 20_000; i += 1) {
    const id = graph.addNode({ id: `n${i}`, kind: 'trace' });
    graph.addEdge({ kind: 'derived_from', from: id, to: previous });
    previous = id;
  }
  const result = graph.ancestry('n20000', { maxDepth: 30_000, maxNodes: 30_000 });
  assert.equal(result.complete, true);
  assert.equal(result.nodes.length, 20_000);
  assert.throws(() => graph.addEdge({ kind: 'derived_from', from: 'n1', to: 'n20000' }), /^Error: cycle$/);
  assert.throws(() => graph.ancestry('n1', { maxDepth: 0 }), /^Error: invalid limits$/);
});

test('supporters with untraceable lineage are never counted as independent', () => {
  const graph = newGraph();
  const subject = capsule(graph, 'subject');
  source(graph, 'deep-root');
  let previous = 'deep-root';
  for (let i = 0; i < 10; i += 1) {
    const id = graph.addNode({ id: `link${i}`, kind: 'trace' });
    graph.addEdge({ kind: 'derived_from', from: id, to: previous });
    previous = id;
  }
  const deep = outcome(graph, 'deep-outcome', { operator: 'a' });
  graph.addEdge({ kind: 'derived_from', from: deep, to: previous });
  graph.addEdge({ kind: 'supports', from: deep, to: subject });
  const shallow = outcome(graph, 'shallow-outcome', { operator: 'b' });
  graph.addEdge({ kind: 'supports', from: shallow, to: subject });

  const evidence = graph.independentLines(subject, { maxDepth: 3 });
  assert.equal(evidence.complete, false);
  assert.equal(evidence.reason, 'limit-exceeded');
  assert.equal(evidence.independentCount, 1);
  assert.equal(evidence.lines.filter(line => line.lineageIncomplete).length, 1);
  assert.equal(graph.independentLines(subject, { maxDepth: 20 }).independentCount, 2);
});

const NODE_ENV_A = {
  contract_digest: 'sha-a',
  contract_version: '1',
  runner_fingerprint: 'runner-1',
};

test('a conflict explained by different environments does not block execution', () => {
  const graph = newGraph();
  const a = capsule(graph, 'api-v1', 1, {
    environment: NODE_ENV_A,
    applicability: { domain: 'inventory', required_conditions: ['paged'] },
  });
  const b = capsule(graph, 'api-v2', 1, {
    environment: { ...NODE_ENV_A, contract_version: '2', contract_digest: 'sha-b' },
    applicability: { domain: 'inventory', required_conditions: ['paged'] },
  });
  graph.addEdge({ kind: 'contradicts', from: a, to: b });

  const fromA = graph.conflicts(a);
  assert.equal(fromA.length, 1);
  assert.equal(fromA[0]?.other, b);
  assert.equal(fromA[0]?.status, 'explained_by_environment');
  assert.deepEqual(
    fromA[0]?.differences.map(item => item.field),
    ['environment.contract_digest', 'environment.contract_version'],
  );
  // The relation is visible from either side.
  assert.equal(graph.conflicts(b)[0]?.other, a);
  assert.deepEqual(graph.executionAllowed(a), {
    allowed: true,
    mode: 'normal',
    reason: 'no unresolved conflicts',
  });
});

test('validity windows that do not overlap explain a conflict', () => {
  const graph = newGraph();
  const a = capsule(graph, 'old', 1, {
    environment: NODE_ENV_A,
    validity: { valid_from: '2026-01-01T00:00:00Z', expires_at: '2026-03-01T00:00:00Z' },
  });
  const b = capsule(graph, 'new', 1, {
    environment: NODE_ENV_A,
    validity: { valid_from: '2026-06-01T00:00:00Z', expires_at: '2026-09-01T00:00:00Z' },
  });
  graph.addEdge({ kind: 'contradicts', from: b, to: a });
  assert.equal(graph.conflicts(a)[0]?.status, 'explained_by_environment');
  assert.equal(graph.conflicts(a)[0]?.differences[0]?.field, 'validity');
});

test('an unresolved conflict limits execution to the sandbox', () => {
  const graph = newGraph();
  const a = capsule(graph, 'left', 1, { environment: NODE_ENV_A, applicability: { domain: 'inventory' } });
  const b = capsule(graph, 'right', 1, { environment: NODE_ENV_A, applicability: { domain: 'inventory' } });
  graph.addEdge({ kind: 'contradicts', from: a, to: b });
  const conflict = graph.conflicts(a)[0];
  assert.equal(conflict?.status, 'unresolved');
  assert.match(conflict?.reason ?? '', /distinguishing experiment/);
  for (const side of [a, b]) {
    const decision = graph.executionAllowed(side);
    assert.equal(decision.allowed, false);
    assert.equal(decision.mode, 'sandbox-only');
    assert.match(decision.reason, /unresolved conflict/);
  }
});

test('capsules with no declared environment cannot be explained away', () => {
  const graph = newGraph();
  const a = capsule(graph, 'bare-a');
  const b = capsule(graph, 'bare-b');
  graph.addEdge({ kind: 'contradicts', from: a, to: b });
  const conflict = graph.conflicts(a)[0];
  assert.equal(conflict?.status, 'unresolved');
  assert.match(conflict?.reason ?? '', /no comparable/);
  assert.equal(graph.executionAllowed(a).mode, 'sandbox-only');
});

test('negative outcomes are not capsule conflicts', () => {
  const graph = newGraph();
  const a = capsule(graph, 'a');
  const failed = outcome(graph, 'failed', { result: 'negative' });
  graph.addEdge({ kind: 'contradicts', from: failed, to: a });
  assert.deepEqual(graph.conflicts(a), []);
  assert.equal(graph.executionAllowed(a).allowed, true);
});

test('execution requires review when lineage exceeds traversal limits', () => {
  const graph = newGraph({ limits: { maxDepth: 2 } });
  const c = capsule(graph, 'deep');
  let previous = c;
  for (let i = 0; i < 5; i += 1) {
    const id = graph.addNode({ id: `t${i}`, kind: 'trace' });
    graph.addEdge({ kind: 'derived_from', from: previous, to: id });
    previous = id;
  }
  const decision = graph.executionAllowed(c);
  assert.equal(decision.allowed, false);
  assert.equal(decision.mode, 'review-required');
});

function buildFamily() {
  const graph = newGraph();
  source(graph, 'root-doc');
  const poisoned = capsule(graph, 'poisoned', 1, { operator: 'owner-1' });
  graph.addEdge({ kind: 'derived_from', from: poisoned, to: 'root-doc' });
  const childIds: string[] = [];
  const grandIds: string[] = [];
  for (let i = 0; i < 3; i += 1) {
    const child = capsule(graph, `child-${i}`, 1, { operator: `owner-c${i}` });
    graph.addEdge({ kind: 'derived_from', from: child, to: poisoned });
    childIds.push(child);
    const grand = capsule(graph, `grand-${i}`, 1, { operator: `owner-g${i}` });
    graph.addEdge({ kind: 'derived_from', from: grand, to: child });
    grandIds.push(grand);
  }
  // A different version of the same capsule is not part of this fan-out.
  const v2 = capsule(graph, 'poisoned', 2, { operator: 'owner-1' });
  graph.addEdge({ kind: 'supersedes', from: v2, to: poisoned });
  const ok = outcome(graph, 'run-ok', { operator: 'runner-x' });
  const bad = outcome(graph, 'run-bad', { operator: 'runner-y', result: 'negative' });
  const onV2 = outcome(graph, 'run-v2', { operator: 'runner-z' });
  graph.addEdge({ kind: 'supports', from: ok, to: poisoned });
  graph.addEdge({ kind: 'contradicts', from: bad, to: poisoned });
  graph.addEdge({ kind: 'supports', from: onV2, to: v2 });
  return { graph, poisoned, childIds, grandIds };
}

test('revocation fan-out reaches descendants through two derivation levels', () => {
  const { graph, poisoned, childIds, grandIds } = buildFamily();
  const fanout = graph.revocationFanout(poisoned);
  assert.equal(fanout.truncated, false);
  assert.equal(fanout.target, capsuleNodeId('poisoned', 1));
  assert.deepEqual(
    fanout.descendants.map(item => [item.id, item.depth]),
    [...childIds.map(id => [id, 1]), ...grandIds.map(id => [id, 2])],
  );
  assert.deepEqual(fanout.affectedOutcomes, ['run-bad', 'run-ok']);
  assert.deepEqual(fanout.affectedOperators, [
    'owner-c0', 'owner-c1', 'owner-c2', 'owner-g0', 'owner-g1', 'owner-g2', 'runner-x', 'runner-y',
  ]);
  const byRef = graph.revocationFanout({ capsuleId: 'poisoned', version: 1 });
  assert.deepEqual(byRef.descendants, fanout.descendants);
});

test('revocation fan-out reports truncation on depth and width limits', () => {
  const { graph, poisoned } = buildFamily();
  const shallow = graph.revocationFanout(poisoned, { maxDepth: 1 });
  assert.equal(shallow.truncated, true);
  assert.equal(shallow.descendants.length, 3);
  const narrow = graph.revocationFanout(poisoned, { maxNodes: 4 });
  assert.equal(narrow.truncated, true);
  assert.equal(narrow.descendants.length < 6, true);
  assert.throws(() => graph.revocationFanout('root-doc'), /^Error: not a capsule$/);
});

test('summary segments outcomes and refuses to rate thin segments', () => {
  const graph = newGraph();
  const v1 = capsule(graph, 'cap', 1);
  const v2 = capsule(graph, 'cap', 2);
  let counter = 0;
  const record = (target: string, result: 'positive' | 'negative', extra: Partial<NodeInput>) => {
    const id = outcome(graph, `o${counter += 1}`, { result, ...extra });
    graph.addEdge({ kind: result === 'positive' ? 'supports' : 'contradicts', from: id, to: target });
  };
  for (let i = 0; i < 4; i += 1) {
    record(v1, 'positive', { taskFamily: 'inventory', operator: 'op-a', model: 'model-1', inputDigest: `p${i}` });
  }
  record(v1, 'negative', { taskFamily: 'inventory', operator: 'op-a', model: 'model-1', inputDigest: 'n1' });
  record(v1, 'positive', { taskFamily: 'inventory', operator: 'op-b', model: 'model-2', inputDigest: 'q1' });
  record(v2, 'positive', { taskFamily: 'inventory', operator: 'op-a', model: 'model-1', inputDigest: 'r1' });
  // Three reruns on one input collapse to a single observation.
  for (let i = 0; i < 3; i += 1) {
    record(v2, 'positive', { taskFamily: 'billing', operator: 'op-c', model: 'model-1', inputDigest: 'same' });
  }

  const summary = graph.summary(v1);
  assert.equal(summary.minObservations, 3);
  assert.equal(summary.totals.rawOutcomes, 10);
  assert.equal(summary.totals.observations, 8);
  assert.equal('rate' in summary.totals, false);

  const big = summary.segments.find(item => item.version === 1 && item.operator === 'op-a');
  assert.equal(big?.positive, 4);
  assert.equal(big?.negative, 1);
  assert.equal(big?.rate, 0.8);

  const thin = summary.segments.find(item => item.operator === 'op-b');
  assert.equal(thin?.rate, INSUFFICIENT_EVIDENCE);
  assert.equal(thin?.rate, 'insufficient evidence');

  const collapsed = summary.segments.find(item => item.taskFamily === 'billing');
  assert.equal(collapsed?.rawOutcomes, 3);
  assert.equal(collapsed?.observations, 1);
  assert.equal(collapsed?.rate, INSUFFICIENT_EVIDENCE);

  const versions = summary.byDimension.version;
  assert.deepEqual(versions.map(item => item.key), [1, 2]);
  assert.equal(versions[0]?.observations, 6);
  assert.equal(versions[1]?.rate, INSUFFICIENT_EVIDENCE);
  assert.deepEqual(summary.byDimension.operator.map(item => item.key), ['op-a', 'op-b', 'op-c']);
  assert.deepEqual(summary.byDimension.model.map(item => item.key), ['model-1', 'model-2']);
  assert.deepEqual(summary.byDimension.taskFamily.map(item => item.key), ['billing', 'inventory']);

  const strict = graph.summary(v1, { minObservations: 6 });
  assert.equal(strict.segments.every(item => item.rate === INSUFFICIENT_EVIDENCE), true);
  assert.throws(() => graph.summary(v1, { minObservations: 0 }), /^Error: invalid limits$/);
  assert.throws(() => graph.summary('missing'), /^Error: unknown node$/);
});

test('summary counts a disagreement between repeats of one input as a failure', () => {
  const graph = newGraph({ minObservations: 1 });
  const target = capsule(graph, 'flaky');
  const good = outcome(graph, 'good', { operator: 'op', inputDigest: 'same' });
  const bad = outcome(graph, 'bad', { operator: 'op', inputDigest: 'same', result: 'negative' });
  graph.addEdge({ kind: 'supports', from: good, to: target });
  graph.addEdge({ kind: 'contradicts', from: bad, to: target });
  const segment = graph.summary(target).segments[0];
  assert.equal(segment?.observations, 1);
  assert.equal(segment?.negative, 1);
  assert.equal(segment?.flakyObservations, 1);
  assert.equal(segment?.rate, 0);
});

test('edge and node rows round trip through the same validation', () => {
  const { graph } = buildFamily();
  const competing = capsule(graph, 'competing', 1, {
    environment: { runner_fingerprint: 'r' },
    applicability: { domain: 'inventory', required_conditions: ['paged'] },
    validity: { expires_at: '2027-01-01T00:00:00Z' },
  });
  graph.addEdge({ kind: 'contradicts', from: competing, to: { capsuleId: 'poisoned', version: 1 } });
  const withDigest = outcome(graph, 'digested', { operator: 'o', model: 'm', taskFamily: 't', inputDigest: 'd' });
  graph.addEdge({ kind: 'supports', from: withDigest, to: competing });

  const nodeRows = graph.toNodeRows();
  const edgeRows = graph.toEdgeRows();
  const copy = JSON.parse(JSON.stringify({ nodeRows, edgeRows }));
  const restored = ProvenanceGraph.fromEdgeRows('tenant-a', copy.edgeRows, copy.nodeRows);

  assert.deepEqual(restored.toNodeRows(), nodeRows);
  assert.deepEqual(restored.toEdgeRows(), edgeRows);
  assert.equal(restored.nodeCount, graph.nodeCount);
  assert.equal(restored.edgeCount, graph.edgeCount);
  assert.deepEqual(restored.revocationFanout('capsule:poisoned@1'), graph.revocationFanout('capsule:poisoned@1'));
  assert.deepEqual(restored.conflicts(competing), graph.conflicts(competing));
  assert.deepEqual(edgeRows[0], {
    tenant_id: 'tenant-a',
    edge_kind: 'contradicts',
    from_id: 'capsule:competing@1',
    from_kind: 'capsule',
    to_id: 'capsule:poisoned@1',
    to_kind: 'capsule',
  });
});

test('rows that would create a cycle or mismatch kinds are rejected on load', () => {
  const graph = newGraph();
  const a = capsule(graph, 'a');
  const b = capsule(graph, 'b');
  graph.addEdge({ kind: 'derived_from', from: a, to: b });
  const nodes = graph.toNodeRows();
  const edges = graph.toEdgeRows();
  const reverse = { ...edges[0], from_id: b, to_id: a, from_kind: 'capsule', to_kind: 'capsule' } as const;
  assert.throws(() => ProvenanceGraph.fromEdgeRows('tenant-a', [...edges, reverse], nodes), /^Error: cycle$/);
  const wrongKind = { ...edges[0], to_kind: 'source' } as const;
  assert.throws(() => ProvenanceGraph.fromEdgeRows('tenant-a', [wrongKind], nodes), /^Error: invalid row$/);
  assert.throws(() => ProvenanceGraph.fromEdgeRows('tenant-a', null as never, nodes), /^Error: invalid row$/);
});

test('graph size limits are enforced', () => {
  const graph = newGraph({ maxGraphNodes: 2, maxGraphEdges: 1 });
  const a = source(graph, 'a');
  const b = capsule(graph, 'b');
  assert.throws(() => source(graph, 'c'), /^Error: graph too large$/);
  graph.addEdge({ kind: 'derived_from', from: b, to: a });
  assert.equal(graph.nodeCount, 2);
});
