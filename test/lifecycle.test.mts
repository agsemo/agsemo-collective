import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import { capsuleDigest, signAttestation, signCapsule, type Capsule } from '../src/memory.mts';
import {
  ALLOWED_TRANSITIONS,
  LIFECYCLE_STATES,
  LifecycleRegistry,
  assertTransition,
  type CapsuleRef,
  type EvidenceLevel,
  type LifecycleEvent,
  type LifecycleState,
} from '../src/lifecycle.mts';

const author = generateKeyPairSync('ed25519');
const checker = generateKeyPairSync('ed25519');
const checker2 = generateKeyPairSync('ed25519');
const NOW = new Date('2026-12-01T00:00:00.000Z');

interface Options {
  id?: string;
  version?: number;
  tenant?: string;
  expires?: string;
  rights?: unknown;
  step?: unknown;
}

function makeCapsule(options: Options = {}): Capsule {
  const payload = {
    kind: 'procedure',
    capsule_id: options.id ?? 'cap-1',
    version: options.version ?? 1,
    scope: { tenant: options.tenant ?? 'tenant-a', collective: 'team-a' },
    environment: { domain: 'inventory', contract_digest: 'd1', contract_version: 'v1', runner_fingerprint: 'r1', capability_fingerprint: 'c1' },
    applicability: { domain: 'inventory' },
    validity: { expires_at: options.expires ?? '2027-06-01T00:00:00.000Z' },
    rights: options.rights === undefined ? { sharing: 'collective' } : options.rights,
    provenance_roots: ['synthetic:trace-1'],
    procedure: { steps: [{ op: 'return', value: { literal: options.step ?? [] } }] },
  };
  return signCapsule(payload as unknown as Omit<Capsule, 'integrity'>, author.privateKey, 'author-key');
}

function setup(onEvent?: (event: LifecycleEvent) => void, clock: { now: Date } = { now: NOW }) {
  const registry = new LifecycleRegistry({
    keys: new Map<string, KeyObject>([['author-key', author.publicKey]]),
    checkerKeys: new Map<string, KeyObject>([
      ['checker-1', checker.publicKey],
      ['checker-2', checker2.publicKey],
      ['author-key', author.publicKey],
    ]),
    now: () => clock.now,
    onEvent,
  });
  return { registry, clock };
}

interface VerifyOptions {
  checkerId?: string;
  passed?: number;
  total?: number;
  level?: EvidenceLevel;
  heldout?: boolean;
  sameOperator?: boolean;
  mode?: 'synthetic' | 'live';
}

function verification(capsule: Capsule, options: VerifyOptions = {}) {
  const checkerId = options.checkerId ?? 'checker-1';
  const key = checkerId === 'checker-2' ? checker2 : checkerId === 'author-key' ? author : checker;
  const total = options.total ?? 3;
  const passed = options.passed ?? total;
  const attestation = signAttestation(capsule, { casesPassed: passed, casesTotal: total, mode: options.mode ?? 'synthetic', checkerId }, key.privateKey);
  return {
    attestation,
    evidenceLevel: options.level ?? 'reproduced',
    checkerId,
    casesPassed: passed,
    casesTotal: total,
    heldout: options.heldout ?? false,
    sameOperator: options.sameOperator ?? true,
    manifest: { runner: 'synthetic-runner', dataset: 'synthetic' },
  } as const;
}

const policy = { policy: {} };

// Drives a fresh capsule to tested, then optionally published.
function toTested(registry: LifecycleRegistry, capsule: Capsule, options: VerifyOptions = {}): CapsuleRef {
  const ref = registry.propose(capsule.scope.tenant, capsule);
  registry.quarantine(ref);
  registry.recordVerification(ref, verification(capsule, options));
  return ref;
}

function toPublished(registry: LifecycleRegistry, capsule: Capsule): CapsuleRef {
  const ref = toTested(registry, capsule);
  const decision = registry.publish(ref, policy);
  assert.deepEqual(decision.reasons, []);
  return ref;
}

test('full happy path: candidate, quarantined, tested, published', () => {
  const events: LifecycleEvent[] = [];
  const { registry } = setup(event => events.push(event));
  const capsule = makeCapsule();
  const ref = registry.propose('tenant-a', capsule);
  assert.equal(registry.status(ref)?.state, 'candidate');
  assert.equal(registry.status(ref)?.canExecute, false);
  registry.quarantine(ref);
  assert.equal(registry.status(ref)?.state, 'quarantined');
  registry.recordVerification(ref, verification(capsule, { level: 'heldout', heldout: true, sameOperator: false }));
  assert.equal(registry.status(ref)?.state, 'tested');
  const decision = registry.publish(ref, policy);
  assert.deepEqual({ published: decision.published, reasons: decision.reasons }, { published: true, reasons: [] });
  const status = registry.status(ref);
  assert.ok(status);
  assert.equal(status.state, 'published');
  assert.equal(status.canExecute, true);
  assert.equal(status.blockedReason, null);
  assert.equal(status.digest, capsuleDigest(capsule));
  assert.equal(status.version, 1);
  assert.deepEqual(status.evidence, { self_reported: 0, reproduced: 1, heldout: 1, independent_operator: 0 });
  assert.deepEqual(status.history.map(entry => [entry.from, entry.to]), [
    [null, 'candidate'],
    ['candidate', 'quarantined'],
    ['quarantined', 'quarantined'],
    ['quarantined', 'tested'],
    ['tested', 'published'],
  ]);
  assert.equal(status.history[0].actor, 'author-key');
  assert.deepEqual(registry.isRunnable(ref, NOW), { runnable: true, reason: null });
  assert.equal(registry.list('tenant-a', { state: 'published' }).length, 1);
  assert.equal(registry.list('tenant-a', { state: 'candidate' }).length, 0);
});

test('transition table is explicit and revoked is terminal', () => {
  assert.deepEqual(ALLOWED_TRANSITIONS.revoked, []);
  for (const from of LIFECYCLE_STATES) {
    for (const to of LIFECYCLE_STATES) {
      const allowed = ALLOWED_TRANSITIONS[from].includes(to);
      if (allowed) assert.doesNotThrow(() => assertTransition(from, to));
      else assert.throws(() => assertTransition(from, to), /Transition not allowed/);
    }
  }
  assert.ok(!ALLOWED_TRANSITIONS.candidate.includes('published'));
  assert.ok(!ALLOWED_TRANSITIONS.candidate.includes('tested'));
  assert.ok(!ALLOWED_TRANSITIONS.quarantined.includes('published'));
});

// Builds a registry where `ref` sits in `target`; supersede needs a published successor in the same tenant.
function reach(target: LifecycleState): { registry: LifecycleRegistry; ref: CapsuleRef; capsule: Capsule; next: CapsuleRef } {
  const { registry } = setup();
  const capsule = makeCapsule();
  const successor = makeCapsule({ version: 2 });
  const next = toPublished(registry, successor);
  const ref = registry.propose('tenant-a', capsule);
  if (target === 'candidate') return { registry, ref, capsule, next };
  registry.quarantine(ref);
  if (target === 'quarantined') return { registry, ref, capsule, next };
  registry.recordVerification(ref, verification(capsule));
  if (target === 'tested') return { registry, ref, capsule, next };
  if (target === 'published') {
    registry.publish(ref, policy);
    return { registry, ref, capsule, next };
  }
  if (target === 'disputed') registry.dispute(ref, 'counterexample');
  if (target === 'stale') registry.markStale(ref, 'review overdue');
  if (target === 'revoked') registry.revoke(ref, { reason: 'poisoned', severity: 'critical' });
  if (target === 'superseded') registry.supersede(ref, next);
  return { registry, ref, capsule, next };
}

test('every state pair is enforced through the public API', () => {
  const attempts: Record<LifecycleState, (ctx: ReturnType<typeof reach>) => unknown> = {
    candidate: () => undefined,
    quarantined: ctx => ctx.registry.quarantine(ctx.ref),
    tested: ctx => ctx.registry.recordVerification(ctx.ref, verification(ctx.capsule, { checkerId: 'checker-2' })),
    published: ctx => {
      const decision = ctx.registry.publish(ctx.ref, policy);
      if (!decision.published) throw new Error('Transition not allowed');
    },
    disputed: ctx => ctx.registry.dispute(ctx.ref, 'because'),
    stale: ctx => ctx.registry.markStale(ctx.ref, 'because'),
    revoked: ctx => ctx.registry.revoke(ctx.ref, { reason: 'because', severity: 'minor' }),
    superseded: ctx => ctx.registry.supersede(ctx.ref, ctx.next),
  };
  for (const from of LIFECYCLE_STATES) {
    for (const to of LIFECYCLE_STATES) {
      if (to === 'candidate') continue;
      const ctx = reach(from);
      if (from === 'tested' && to === 'tested') continue;
      const allowed = ALLOWED_TRANSITIONS[from].includes(to);
      // A repeated passing verification in tested/published is recorded without a transition; handled below.
      if (to === 'tested' && (from === 'published' || from === 'tested')) continue;
      if (allowed) {
        attempts[to](ctx);
        assert.equal(ctx.registry.status(ctx.ref)?.state, to, `${from} -> ${to}`);
      } else {
        assert.throws(() => attempts[to](ctx), Error, `${from} -> ${to}`);
        assert.equal(ctx.registry.status(ctx.ref)?.state, from, `${from} -> ${to} left state unchanged`);
      }
    }
  }
});

test('a passing verification in published state does not change the state', () => {
  const { registry } = setup();
  const capsule = makeCapsule();
  const ref = toPublished(registry, capsule);
  registry.recordVerification(ref, verification(capsule, { checkerId: 'checker-2' }));
  assert.equal(registry.status(ref)?.state, 'published');
  assert.equal(registry.status(ref)?.verifications.length, 2);
});

test('verification is not accepted for a candidate or a revoked record', () => {
  const { registry } = setup();
  const capsule = makeCapsule();
  const ref = registry.propose('tenant-a', capsule);
  assert.throws(() => registry.recordVerification(ref, verification(capsule)), /not accepted/);
  registry.revoke(ref, { reason: 'bad', severity: 'major' });
  assert.throws(() => registry.recordVerification(ref, verification(capsule)), /not accepted/);
  assert.equal(registry.status(ref)?.verifications.length, 0);
});

test('disputed returns to tested only through a new passing verification', () => {
  const { registry } = setup();
  const capsule = makeCapsule();
  const ref = toPublished(registry, capsule);
  registry.dispute(ref, 'contradicting trace');
  assert.equal(registry.status(ref)?.canExecute, false);
  assert.match(registry.status(ref)?.blockedReason ?? '', /^disputed/);
  assert.equal(registry.publish(ref, policy).published, false);
  // Failed and replayed verifications do not bring it back.
  registry.recordVerification(ref, verification(capsule, { passed: 1, total: 3, checkerId: 'checker-2' }));
  assert.equal(registry.status(ref)?.state, 'disputed');
  const replay = registry.status(ref)?.verifications[0];
  assert.ok(replay);
  assert.throws(() => registry.recordVerification(ref, { ...verification(capsule), attestation: replay.attestation }), /already recorded/);
  assert.equal(registry.status(ref)?.state, 'disputed');
  registry.recordVerification(ref, verification(capsule, { checkerId: 'checker-2', total: 5 }));
  assert.equal(registry.status(ref)?.state, 'tested');
});

test('author self-attestation never promotes and never raises evidence', () => {
  const { registry } = setup();
  const capsule = makeCapsule();
  const ref = registry.propose('tenant-a', capsule);
  registry.quarantine(ref);
  const record = registry.recordVerification(ref, verification(capsule, { checkerId: 'author-key', level: 'independent_operator', heldout: true, sameOperator: false }));
  assert.equal(record.author_self_attested, true);
  assert.equal(record.qualifying, false);
  assert.equal(record.evidence_level, 'self_reported');
  assert.equal(record.heldout, false);
  const status = registry.status(ref);
  assert.equal(status?.state, 'quarantined');
  assert.deepEqual(status?.evidence, { self_reported: 1, reproduced: 0, heldout: 0, independent_operator: 0 });
  assert.equal(registry.publish(ref, policy).published, false);
});

test('a candidate cannot be published or tested directly and unknown checkers are rejected', () => {
  const { registry } = setup();
  const capsule = makeCapsule();
  const ref = registry.propose('tenant-a', capsule);
  const decision = registry.publish(ref, policy);
  assert.equal(decision.published, false);
  assert.ok(decision.reasons.includes('state_candidate'));
  registry.quarantine(ref);
  const rogue = generateKeyPairSync('ed25519');
  const forged = signAttestation(capsule, { casesPassed: 1, casesTotal: 1, mode: 'synthetic', checkerId: 'checker-1' }, rogue.privateKey);
  assert.throws(() => registry.recordVerification(ref, { ...verification(capsule), attestation: forged, casesPassed: 1, casesTotal: 1 }), /signature/);
  const unknown = signAttestation(capsule, { casesPassed: 1, casesTotal: 1, mode: 'synthetic', checkerId: 'nobody' }, rogue.privateKey);
  assert.throws(() => registry.recordVerification(ref, { ...verification(capsule), attestation: unknown, checkerId: 'nobody', casesPassed: 1, casesTotal: 1 }), /Untrusted checker/);
  const other = makeCapsule({ id: 'other' });
  assert.throws(() => registry.recordVerification(ref, verification(other)), /does not match capsule/);
  assert.equal(registry.status(ref)?.verifications.length, 0);
});

test('failed and inconclusive verifications are retained and never promote', () => {
  const { registry } = setup();
  const capsule = makeCapsule();
  const ref = registry.propose('tenant-a', capsule);
  registry.quarantine(ref);
  const failed = registry.recordVerification(ref, verification(capsule, { passed: 2, total: 3 }));
  const empty = registry.recordVerification(ref, verification(capsule, { passed: 0, total: 0, checkerId: 'checker-2' }));
  const wrongMode = registry.recordVerification(ref, verification(capsule, { mode: 'live' }));
  assert.equal(failed.result, 'failed');
  assert.equal(empty.result, 'inconclusive');
  assert.equal(wrongMode.result, 'inconclusive');
  const status = registry.status(ref);
  assert.equal(status?.state, 'quarantined');
  assert.equal(status?.verifications.length, 3);
  assert.deepEqual(status?.evidence, { self_reported: 0, reproduced: 0, heldout: 0, independent_operator: 0 });
  // A later pass promotes; the failures stay in the record.
  registry.recordVerification(ref, verification(capsule, { total: 4 }));
  const after = registry.status(ref);
  assert.equal(after?.state, 'tested');
  assert.deepEqual(after?.verifications.map(v => v.result), ['failed', 'inconclusive', 'inconclusive', 'passed']);
});

test('verification input is validated', () => {
  const { registry } = setup();
  const capsule = makeCapsule();
  const ref = registry.propose('tenant-a', capsule);
  registry.quarantine(ref);
  const base = verification(capsule);
  assert.throws(() => registry.recordVerification(ref, { ...base, casesPassed: 4 }), /case counts/);
  assert.throws(() => registry.recordVerification(ref, { ...base, evidenceLevel: 'independent_operator', sameOperator: true }), /not independent/);
  assert.throws(() => registry.recordVerification(ref, { ...base, evidenceLevel: 'heldout', heldout: false }), /Held-out/);
  assert.throws(() => registry.recordVerification(ref, { ...base, evidenceLevel: 'reproduced', heldout: true }), /lower than/);
  assert.throws(() => registry.recordVerification(ref, { ...base, manifest: [] as unknown as Record<string, unknown> }), /Manifest/);
  assert.throws(() => registry.recordVerification(ref, { ...base, checkerId: 'checker-2' }), /does not match record/);
  assert.equal(registry.status(ref)?.verifications.length, 0);
});

test('publish is refused with reasons instead of failing silently', () => {
  const { registry } = setup();
  // Expired, no rights, only self-reported evidence.
  const expired = makeCapsule({ id: 'expired', expires: '2026-06-01T00:00:00.000Z' });
  const noRights = makeCapsule({ id: 'no-rights', rights: { sharing: 'none' } });
  const missingRights = makeCapsule({ id: 'missing-rights', rights: null });
  const selfOnly = makeCapsule({ id: 'self-only' });
  const expiredRef = toTested(registry, expired);
  const noRightsRef = toTested(registry, noRights);
  const missingRef = toTested(registry, missingRights);
  const selfRef = toTested(registry, selfOnly, { level: 'self_reported' });
  assert.deepEqual(registry.publish(expiredRef, policy), { published: false, reasons: ['validity_expired'], state: 'tested' });
  assert.deepEqual(registry.publish(noRightsRef, policy).reasons, ['rights_do_not_allow_sharing']);
  assert.deepEqual(registry.publish(missingRef, policy).reasons, ['rights_do_not_allow_sharing']);
  assert.deepEqual(registry.publish(selfRef, policy).reasons, ['no_verification_above_self_reported']);
  for (const ref of [expiredRef, noRightsRef, missingRef, selfRef]) assert.equal(registry.status(ref)?.state, 'tested');
  const wrongScope = registry.publish(toTested(registry, makeCapsule({ id: 'scoped' })), { policy: { collectives: ['team-b'] } });
  assert.deepEqual(wrongScope.reasons, ['scope_invalid']);
  const strictCapsule = makeCapsule({ id: 'strict' });
  const strict = toTested(registry, strictCapsule);
  assert.deepEqual(registry.publish(strict, { policy: { requireHeldout: true, requireIndependentOperator: true } }).reasons, [
    'heldout_verification_required',
    'independent_operator_verification_required',
  ]);
  registry.recordVerification(strict, verification(strictCapsule, { level: 'independent_operator', heldout: true, sameOperator: false, checkerId: 'checker-2' }));
  assert.equal(registry.publish(strict, { policy: { requireHeldout: true, requireIndependentOperator: true } }).published, true);
  assert.deepEqual(registry.status(strict)?.evidence, { self_reported: 0, reproduced: 2, heldout: 1, independent_operator: 1 });
});

test('publish reports multiple reasons together and throws only on programmer errors', () => {
  const { registry } = setup();
  const capsule = makeCapsule({ expires: '2026-01-01T00:00:00.000Z', rights: { sharing: 'none' } });
  const ref = toTested(registry, capsule, { level: 'self_reported' });
  assert.deepEqual(registry.publish(ref, policy).reasons, ['validity_expired', 'rights_do_not_allow_sharing', 'no_verification_above_self_reported']);
  // @ts-expect-error missing policy is a programmer error
  assert.throws(() => registry.publish(ref, {}), TypeError);
  assert.throws(() => registry.publish({ tenant: 'tenant-a', capsule_id: 'cap-1', version: 0 }, policy), TypeError);
});

test('revoke blocks isRunnable and is terminal', () => {
  const events: LifecycleEvent[] = [];
  const { registry } = setup(event => events.push(event));
  const capsule = makeCapsule();
  const ref = toPublished(registry, capsule);
  assert.equal(registry.isRunnable(ref, NOW).runnable, true);
  registry.revoke(ref, { reason: 'leaked data', severity: 'critical' });
  const decision = registry.isRunnable(ref, NOW);
  assert.equal(decision.runnable, false);
  assert.match(decision.reason ?? '', /^revoked: leaked data/);
  const status = registry.status(ref);
  assert.equal(status?.canExecute, false);
  assert.deepEqual(status?.revocation && { reason: status.revocation.reason, severity: status.revocation.severity }, { reason: 'leaked data', severity: 'critical' });
  assert.equal(events.at(-1)?.type, 'lifecycle.revoked');
  assert.equal(events.at(-1)?.payload.severity, 'critical');
  assert.throws(() => registry.revoke(ref, { reason: 'again', severity: 'minor' }), /not allowed/);
  assert.throws(() => registry.dispute(ref, 'x'), /not allowed/);
  assert.throws(() => registry.recordVerification(ref, verification(capsule, { checkerId: 'checker-2' })), /not accepted/);
  assert.equal(registry.publish(ref, policy).published, false);
  // Old verifications and history are untouched.
  assert.equal(registry.status(ref)?.verifications.length, 1);
  assert.throws(() => registry.revoke(ref, { reason: 'x', severity: 'bogus' as 'minor' }), TypeError);
});

test('isRunnable is conservative: expiry, state, digest and unknown refs', () => {
  const { registry } = setup();
  const capsule = makeCapsule({ expires: '2026-12-02T00:00:00.000Z' });
  const ref = toPublished(registry, capsule);
  assert.equal(registry.isRunnable(ref, '2026-12-01T12:00:00.000Z').runnable, true);
  assert.deepEqual(registry.isRunnable(ref, '2026-12-02T00:00:00.000Z'), { runnable: false, reason: 'expired' });
  assert.deepEqual(registry.isRunnable(ref, NOW, 'deadbeef'), { runnable: false, reason: 'digest_mismatch' });
  assert.equal(registry.isRunnable(ref, NOW, capsuleDigest(capsule)).runnable, true);
  assert.deepEqual(registry.isRunnable({ ...ref, version: 9 }, NOW), { runnable: false, reason: 'not_found' });
  assert.equal(registry.status(ref, '2026-12-03T00:00:00.000Z')?.canExecute, false);
  assert.throws(() => registry.isRunnable(ref, 'not a time'), TypeError);
  const tested = toTested(registry, makeCapsule({ id: 'only-tested' }));
  assert.equal(registry.isRunnable(tested, NOW).runnable, false);
});

test('supersede requires a published, higher version of the same capsule', () => {
  const { registry } = setup();
  const v1 = makeCapsule({ version: 1 });
  const v2 = makeCapsule({ version: 2 });
  const v3 = makeCapsule({ version: 3 });
  const other = makeCapsule({ id: 'other', version: 5 });
  const ref1 = toPublished(registry, v1);
  const ref2 = toTested(registry, v2);
  const refOther = toPublished(registry, other);
  assert.throws(() => registry.supersede(ref1, ref2), /must be published/);
  assert.throws(() => registry.supersede(ref1, refOther), /same capsule id/);
  assert.throws(() => registry.supersede(ref1, ref1), /higher version/);
  registry.publish(ref2, policy);
  const ref3 = toPublished(registry, v3);
  assert.throws(() => registry.supersede(ref3, ref2), /higher version/);
  registry.supersede(ref1, ref2);
  const status = registry.status(ref1);
  assert.equal(status?.state, 'superseded');
  assert.equal(status?.superseded_by, 2);
  assert.equal(status?.canExecute, false);
  assert.equal(registry.isRunnable(ref1, NOW).runnable, false);
  assert.equal(registry.status(ref2)?.state, 'published');
  assert.throws(() => registry.supersede(ref1, ref3), /not allowed/);
  // Unknown successor looks the same as any missing record.
  assert.throws(() => registry.supersede(ref2, { ...ref3, version: 4 }), /not found/);
});

test('expiry sweep marks expired live records stale and leaves the rest', () => {
  const clock = { now: NOW };
  const events: LifecycleEvent[] = [];
  const { registry } = setup(event => events.push(event), clock);
  const soon = makeCapsule({ id: 'soon', expires: '2026-12-10T00:00:00.000Z' });
  const late = makeCapsule({ id: 'late', expires: '2027-12-10T00:00:00.000Z' });
  const soonRef = toPublished(registry, soon);
  const testedSoon = toTested(registry, makeCapsule({ id: 'soon-tested', expires: '2026-12-10T00:00:00.000Z' }));
  const lateRef = toPublished(registry, late);
  const candidate = registry.propose('tenant-a', makeCapsule({ id: 'soon-candidate', expires: '2026-12-10T00:00:00.000Z' }));
  assert.deepEqual(registry.expire('2026-12-05T00:00:00.000Z'), []);
  const swept = registry.expire('2026-12-11T00:00:00.000Z');
  assert.deepEqual(swept.map(ref => ref.capsule_id).sort(), ['soon', 'soon-tested']);
  assert.equal(registry.status(soonRef)?.state, 'stale');
  assert.equal(registry.status(testedSoon)?.state, 'stale');
  assert.equal(registry.status(lateRef)?.state, 'published');
  assert.equal(registry.status(candidate)?.state, 'candidate');
  assert.equal(registry.status(soonRef)?.history.at(-1)?.reason, 'validity expired');
  assert.equal(events.at(-1)?.type, 'lifecycle.stale');
  assert.deepEqual(registry.expire('2026-12-12T00:00:00.000Z'), []);
});

test('tenants are isolated and foreign lookups look like not found', () => {
  const { registry } = setup();
  const a = makeCapsule({ tenant: 'tenant-a' });
  const b = makeCapsule({ tenant: 'tenant-b' });
  const refA = toPublished(registry, a);
  assert.throws(() => registry.propose('tenant-b', a), /does not match tenant/);
  const foreign = { ...refA, tenant: 'tenant-b' };
  const missing = { tenant: 'tenant-a', capsule_id: 'missing', version: 1 };
  assert.equal(registry.status(foreign), undefined);
  assert.equal(registry.status(missing), undefined);
  assert.deepEqual(registry.isRunnable(foreign, NOW), registry.isRunnable(missing, NOW));
  const messageOf = (action: () => unknown) => {
    try {
      action();
    } catch (error) {
      return (error as Error).message;
    }
    return '';
  };
  const calls: Array<(ref: CapsuleRef) => unknown> = [
    ref => registry.quarantine(ref),
    ref => registry.dispute(ref, 'x'),
    ref => registry.markStale(ref, 'x'),
    ref => registry.revoke(ref, { reason: 'x', severity: 'minor' }),
    ref => registry.publish(ref, policy),
    ref => registry.recordVerification(ref, verification(a)),
  ];
  for (const call of calls) {
    assert.equal(messageOf(() => call(foreign)), 'Capsule not found');
    assert.equal(messageOf(() => call(foreign)), messageOf(() => call(missing)));
  }
  assert.equal(registry.status(refA)?.state, 'published');
  // The same capsule id in another tenant is an independent record.
  const refB = registry.propose('tenant-b', b);
  assert.equal(registry.list('tenant-b').length, 1);
  assert.equal(registry.list('tenant-a').length, 1);
  assert.equal(registry.status(refB)?.state, 'candidate');
  assert.deepEqual(registry.list('tenant-c'), []);
  // Cross-tenant supersede is refused as not found.
  const b2 = makeCapsule({ tenant: 'tenant-b', version: 2 });
  const refB2 = toPublished(registry, b2);
  assert.throws(() => registry.supersede(refA, refB2), /not found/);
});

test('payload is immutable per version; a changed payload needs a new version', () => {
  const { registry } = setup();
  const v1 = makeCapsule({ step: [] });
  const changed = makeCapsule({ step: [1] });
  const ref = registry.propose('tenant-a', v1);
  assert.notEqual(capsuleDigest(v1), capsuleDigest(changed));
  assert.throws(() => registry.propose('tenant-a', changed), /immutable/);
  assert.equal(registry.status(ref)?.digest, capsuleDigest(v1));
  // Re-proposing the identical payload is idempotent and does not reset anything.
  registry.quarantine(ref);
  const again = registry.propose('tenant-a', v1);
  assert.deepEqual(again, ref);
  assert.equal(registry.status(ref)?.state, 'quarantined');
  assert.equal(registry.status(ref)?.history.length, 2);
  // The new version is a separate record with its own digest and state.
  const v2 = makeCapsule({ version: 2, step: [1] });
  const ref2 = registry.propose('tenant-a', v2);
  assert.equal(registry.status(ref2)?.state, 'candidate');
  assert.notEqual(registry.status(ref2)?.digest, registry.status(ref)?.digest);
  // Verification of v1 cannot be replayed against v2.
  assert.throws(() => registry.recordVerification(ref2, verification(v1)), /does not match capsule/);
  // Returned status is a copy.
  const status = registry.status(ref);
  assert.ok(status);
  status.history.length = 0;
  status.state = 'published';
  assert.equal(registry.status(ref)?.state, 'quarantined');
  assert.equal(registry.status(ref)?.history.length, 2);
  // Untrusted or tampered signatures are refused.
  assert.throws(() => registry.propose('tenant-a', { ...makeCapsule({ id: 'forged' }), claim: 'extra' } as unknown as Capsule), /signature/);
});

test('events follow the state changes and aggregate_version increases per record', () => {
  const events: LifecycleEvent[] = [];
  const { registry } = setup(event => events.push(event));
  const capsule = makeCapsule();
  const other = makeCapsule({ id: 'other' });
  const ref = registry.propose('tenant-a', capsule);
  registry.propose('tenant-a', other);
  registry.quarantine(ref);
  registry.recordVerification(ref, verification(capsule));
  registry.publish(ref, policy);
  registry.dispute(ref, 'counterexample');
  const mine = events.filter(event => event.aggregate_id === 'cap-1@1');
  assert.deepEqual(mine.map(event => event.type), [
    'lifecycle.proposed',
    'lifecycle.quarantined',
    'lifecycle.verification_recorded',
    'lifecycle.tested',
    'lifecycle.published',
    'lifecycle.disputed',
  ]);
  assert.deepEqual(mine.map(event => event.aggregate_version), [1, 2, 3, 4, 5, 6]);
  assert.deepEqual(events.filter(event => event.aggregate_id === 'other@1').map(event => event.aggregate_version), [1]);
  assert.equal(new Set(events.map(event => event.event_id)).size, events.length);
  for (const event of events) {
    assert.equal(event.tenant_id, 'tenant-a');
    assert.equal(event.occurred_at, NOW.toISOString());
  }
  assert.equal(mine[5].payload.from, 'published');
  assert.equal(mine[5].payload.to, 'disputed');
  assert.equal(mine[5].payload.reason, 'counterexample');
  // Each event matches one history entry.
  assert.equal(registry.status(ref)?.history.length, mine.length);
  // Events are frozen, and a throwing subscriber does not break the registry.
  assert.throws(() => {
    (mine[0].payload as Record<string, unknown>).to = 'published';
  }, TypeError);
  const boom = setup(() => {
    throw new Error('subscriber failure');
  }).registry;
  const boomRef = boom.propose('tenant-a', capsule);
  assert.equal(boom.status(boomRef)?.state, 'candidate');
});

test('list filters by tenant and state and orders by id and version', () => {
  const { registry } = setup();
  toPublished(registry, makeCapsule({ id: 'b', version: 1 }));
  registry.propose('tenant-a', makeCapsule({ id: 'a', version: 2 }));
  registry.propose('tenant-a', makeCapsule({ id: 'a', version: 1 }));
  assert.deepEqual(registry.list('tenant-a').map(status => [status.version, status.state]), [
    [1, 'candidate'],
    [2, 'candidate'],
    [1, 'published'],
  ]);
  assert.equal(registry.list('tenant-a', { state: 'candidate' }).length, 2);
  assert.throws(() => registry.list('tenant-a', { state: 'bogus' as LifecycleState }), TypeError);
  assert.throws(() => registry.list(''), TypeError);
});
