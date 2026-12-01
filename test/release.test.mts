import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { signCapsule, verifyCapsule, capsuleDigest, type Capsule } from '../src/memory.mts';
import { inventoryProcedure, type Procedure } from '../src/runtime.mts';
import { assertPublicSafe, createPublicRelease, findPublicUnsafe, type ReleaseOptions, type ReleaseResult } from '../src/release.mts';

const author = generateKeyPairSync('ed25519');
const publisher = generateKeyPairSync('ed25519');
const PRIVATE_ID = 'private-capsule-7f3a9c';
const TENANT = 'tenant-acme-prod';
const INTERNAL_OBJECT = 'obj-4471-internal';

function privateCapsule(overrides: Record<string, unknown> = {}): Capsule {
  return signCapsule(
    {
      kind: 'procedure',
      capsule_id: PRIVATE_ID,
      version: 4,
      scope: { tenant: TENANT, collective: 'team-private' },
      environment: {
        domain: 'inventory',
        contract_digest: 'a'.repeat(64),
        contract_version: 'v1',
        runner_fingerprint: 'runner-1',
        capability_fingerprint: 'read-only',
      },
      applicability: { domain: 'inventory', read_write_class: 'read-only' },
      validity: { expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      procedure: inventoryProcedure(5),
      provenance_roots: ['team-private-root'],
      ...overrides,
    } as unknown as Omit<Capsule, 'integrity'>,
    author.privateKey,
    'private-author-key',
  );
}

function options(overrides: Partial<ReleaseOptions> = {}): ReleaseOptions {
  return {
    reviewer: { id: 'reviewer-jane', kind: 'human' },
    rights: { public_sharing: true, license: 'Apache-2.0' },
    approvedScope: { tenant: TENANT, collective: 'team-private' },
    publicProducerRef: 'team-public-producer',
    signingKey: publisher.privateKey,
    keyId: 'public-release-key',
    auditSecret: 'audit-secret-with-enough-length',
    forbiddenLiterals: [INTERNAL_OBJECT],
    ...overrides,
  };
}

function refused(result: ReleaseResult): string[] {
  assert.equal(result.released, false);
  return result.released ? [] : result.reasons;
}

test('release builds a new signed public capsule without private identifiers', () => {
  const source = privateCapsule();
  const result = createPublicRelease(source, options());
  assert.equal(result.released, true);
  if (!result.released) return;
  const { capsule, audit } = result;
  assert.equal(verifyCapsule(capsule, new Map([['public-release-key', publisher.publicKey]])), true);
  assert.equal(verifyCapsule(capsule, new Map([['private-author-key', author.publicKey]])), false);
  assert.equal(capsule.version, 1);
  assert.notEqual(capsule.capsule_id, PRIVATE_ID);
  assert.equal(capsule.integrity.key_id, 'public-release-key');
  assert.equal(capsule.lineage.derived_from.length, 1);
  assert.match(capsule.lineage.derived_from[0], /^pubsrc-[0-9a-f]{32}$/);
  assert.equal(capsule.lineage.producer, 'team-public-producer');
  assert.deepEqual(capsule.scope, { tenant: 'public', collective: 'public', visibility: 'public' });
  assert.equal(capsule.rights.license, 'Apache-2.0');
  const text = JSON.stringify(capsule);
  for (const forbidden of [PRIVATE_ID, TENANT, 'team-private', 'private-author-key', 'team-private-root', INTERNAL_OBJECT, source.integrity.digest, source.integrity.signature]) {
    assert.equal(text.includes(forbidden), false, `release must not contain ${forbidden}`);
  }
  assert.equal(source.capsule_id, PRIVATE_ID, 'source capsule is untouched');
  assert.equal(audit.public_digest, capsuleDigest(capsule));
  assert.equal(audit.public_capsule_id, capsule.capsule_id);
  assert.equal(audit.reviewer.id, 'reviewer-jane');
  assert.match(audit.source_digest_hmac, /^[0-9a-f]{64}$/);
  assert.notEqual(audit.source_digest_hmac, capsuleDigest(source));
  assert.ok(audit.release_id && Date.parse(audit.at) > 0);
  assert.ok(audit.removed_fields.includes('provenance_roots'));
  assert.ok(audit.removed_fields.includes('scope'));
  assert.equal(JSON.stringify(audit).includes(PRIVATE_ID), false);
  assert.equal(JSON.stringify(audit).includes(TENANT), false);
});

test('audit digest depends on the secret and releases get fresh ids', () => {
  const source = privateCapsule();
  const first = createPublicRelease(source, options());
  const second = createPublicRelease(source, options());
  const other = createPublicRelease(source, options({ auditSecret: 'another-secret-with-enough-length' }));
  assert.ok(first.released && second.released && other.released);
  if (!first.released || !second.released || !other.released) return;
  assert.notEqual(first.capsule.capsule_id, second.capsule.capsule_id);
  assert.equal(first.audit.source_digest_hmac, second.audit.source_digest_hmac);
  assert.notEqual(first.audit.source_digest_hmac, other.audit.source_digest_hmac);
  assert.equal(first.capsule.lineage.derived_from[0], second.capsule.lineage.derived_from[0]);
});

test('unknown fields are dropped from the new capsule and listed in the audit record', () => {
  const source = privateCapsule({
    claim: 'extra top level',
    environment: {
      domain: 'inventory',
      contract_digest: 'a'.repeat(64),
      contract_version: 'v1',
      runner_fingerprint: 'runner-1',
      capability_fingerprint: 'read-only',
      note: 'extra env field',
    },
  });
  const result = createPublicRelease(source, options());
  assert.ok(result.released);
  if (!result.released) return;
  assert.equal('claim' in result.capsule, false);
  assert.equal('note' in result.capsule.environment, false);
  assert.ok(result.audit.removed_fields.includes('claim'));
  assert.ok(result.audit.removed_fields.includes('environment.note'));
});

test('refuses when rights do not allow public sharing', () => {
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ rights: { public_sharing: false } }))).includes('rights_not_public'));
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ rights: undefined }))).includes('rights_not_public'));
});

test('refuses operations outside the public allowlist', () => {
  const procedure: Procedure = {
    steps: [
      { op: 'call', operation_id: 'billing.export', params: { literal: {} }, save_as: 'x' },
      { op: 'return', value: { literal: 1 } },
    ],
  };
  const reasons = refused(createPublicRelease(privateCapsule({ procedure }), options()));
  assert.ok(reasons.includes('operation_not_public:billing.export'));
  const nested: Procedure = {
    steps: [
      { op: 'repeat_until', max_iterations: 2, until: { eq: [true, true] }, steps: [{ op: 'call', operation_id: 'db.dump', params: { literal: {} }, save_as: 'y' }] },
      { op: 'return', value: { literal: 1 } },
    ],
  };
  assert.ok(refused(createPublicRelease(privateCapsule({ procedure: nested }), options())).includes('operation_not_public:db.dump'));
  const allowed = createPublicRelease(privateCapsule({ procedure }), options({ publicOperations: ['billing.export'] }));
  assert.equal(allowed.released, true);
});

test('refuses secrets, personal data and internal addresses anywhere in the payload', () => {
  const samples: Array<[string, string]> = [
    ['url_credentials', 'https://user:pw123@api.example.com/v1'],
    ['url_signed_query', 'https://files.example.com/a.json?X-Amz-Signature=abc123&X-Amz-Expires=60'],
    ['url_signed_query', 'https://files.example.com/a.json?token=abc'],
    ['internal_host', 'https://billing.corp.internal/api'],
    ['internal_host', 'http://localhost:8080/health'],
    ['private_ip', 'connect to 10.20.30.40 first'],
    ['private_ip', 'http://192.168.1.5/x'],
    ['private_ip', 'host 172.16.0.9'],
    ['bearer_token', 'Authorization uses Bearer abcdef123456789'],
    ['jwt', 'eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiIxMjM0NTYifQ.c2lnbmF0dXJl'],
    ['private_key_block', '-----BEGIN PRIVATE KEY-----'],
    ['key_like', 'AKIAABCDEFGHIJKLMNOP'],
    ['key_like', 'sk-abcdefghijklmnopqrstuvwxyz123456'],
    ['secret_assignment', 'api_key=abcd1234efgh'],
    ['email', 'contact jane.doe@example.com'],
    ['forbidden_literal', `ref ${INTERNAL_OBJECT} here`],
    ['forbidden_literal', `ref ${INTERNAL_OBJECT.toUpperCase()} here`],
    ['forbidden_literal', 'ref obj-4471-%69nternal here'],
  ];
  for (const [code, text] of samples) {
    const procedure: Procedure = { steps: [{ op: 'set', name: 'note', value: text }, { op: 'return', value: { literal: 1 } }] };
    const reasons = refused(createPublicRelease(privateCapsule({ procedure }), options()));
    assert.ok(
      reasons.some(reason => reason.startsWith('sensitive_content:' + code)),
      `${code} not reported for ${text}: ${reasons.join(' | ')}`,
    );
    assert.equal(reasons.join('').includes(text), false, 'reasons must not echo the matched text');
  }
});

test('refuses secrets in fields that would be dropped and in key names', () => {
  const hidden = privateCapsule({ internal_notes: 'mail ops@corp.example.org' });
  assert.ok(refused(createPublicRelease(hidden, options())).some(reason => reason.includes('email')));
  const procedure: Procedure = { steps: [{ op: 'set', name: 'x', value: { object: { password: { literal: 'hunter2-long' } } } }, { op: 'return', value: { literal: 1 } }] };
  assert.ok(refused(createPublicRelease(privateCapsule({ procedure }), options())).some(reason => reason.includes('secret_key_name')));
});

test('refuses private identifiers that appear inside the procedure', () => {
  const procedure: Procedure = { steps: [{ op: 'set', name: 'owner', value: TENANT }, { op: 'return', value: { literal: 1 } }] };
  assert.ok(refused(createPublicRelease(privateCapsule({ procedure }), options({ forbiddenLiterals: [] }))).some(reason => reason.startsWith('sensitive_content:forbidden_literal')));
});

test('refuses when the scope is not explicitly approved for public', () => {
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ approvedScope: undefined }))).includes('scope_not_approved_for_public'));
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ approvedScope: { tenant: TENANT, collective: 'other-team' } }))).includes('scope_not_approved_for_public'));
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ approvedScope: { tenant: 'tenant-b', collective: 'team-private' } }))).includes('scope_not_approved_for_public'));
});

test('refuses without a named human or policy reviewer', () => {
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ reviewer: undefined }))).includes('reviewer_required'));
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ reviewer: { id: '  ', kind: 'human' } }))).includes('reviewer_required'));
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ reviewer: { id: 'unknown', kind: 'human' } }))).includes('reviewer_required'));
  // @ts-expect-error an automated model is not an accepted reviewer kind
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ reviewer: { id: 'gpt', kind: 'model' } }))).includes('reviewer_required'));
  const policy = createPublicRelease(privateCapsule(), options({ reviewer: { id: 'policy:public-release-v1', kind: 'policy' } }));
  assert.equal(policy.released, true);
});

test('refuses expired capsules, bad source signatures and malformed capsules', () => {
  const expired = privateCapsule({ validity: { expires_at: '2000-01-01T00:00:00.000Z' } });
  assert.ok(refused(createPublicRelease(expired, options())).includes('capsule_expired'));
  const keys = new Map([['private-author-key', publisher.publicKey]]);
  assert.ok(refused(createPublicRelease(privateCapsule(), options({ sourceKeys: keys }))).includes('source_signature_invalid'));
  const trusted = new Map([['private-author-key', author.publicKey]]);
  assert.equal(createPublicRelease(privateCapsule(), options({ sourceKeys: trusted })).released, true);
  const malformed = { ...privateCapsule(), procedure: { steps: [] } } as Capsule;
  assert.ok(refused(createPublicRelease(malformed, options())).includes('invalid_capsule'));
});

test('all reasons are reported together and nothing is released', () => {
  const procedure: Procedure = { steps: [{ op: 'call', operation_id: 'x.y', params: { literal: {} }, save_as: 'r' }, { op: 'return', value: { literal: 'a@b.example' } }] };
  const reasons = refused(
    createPublicRelease(privateCapsule({ procedure }), options({ rights: { public_sharing: false }, reviewer: { id: '', kind: 'human' } })),
  );
  for (const code of ['rights_not_public', 'reviewer_required', 'operation_not_public:x.y']) assert.ok(reasons.includes(code));
  assert.ok(reasons.some(reason => reason.includes('email')));
});

test('configuration errors throw instead of releasing', () => {
  assert.throws(() => createPublicRelease(privateCapsule(), options({ auditSecret: 'short' })), /auditSecret/);
  assert.throws(() => createPublicRelease(privateCapsule(), options({ publicProducerRef: 'has space' })), /publicProducerRef/);
  assert.throws(() => createPublicRelease(privateCapsule(), options({ keyId: '' })), /keyId/);
  assert.throws(() => createPublicRelease(privateCapsule(), options({ forbiddenLiterals: ['ab'] })), /forbidden literals/);
});

test('assertPublicSafe is reusable for outbound payloads', () => {
  assert.doesNotThrow(() => assertPublicSafe({ intent: 'X', question: 'Which contract version is v1?', contract_version: 'v1', digest: 'a'.repeat(64) }));
  assert.throws(() => assertPublicSafe({ question: 'mail me at a@b.example' }), /Public safety check failed: email@\$\.question/);
  assert.throws(() => assertPublicSafe({ nested: [{ url: 'http://10.0.0.5/x' }] }), /private_ip@\$\.nested\[0\]\.url/);
  assert.throws(() => assertPublicSafe({ q: 'about ' + INTERNAL_OBJECT }, { forbiddenLiterals: [INTERNAL_OBJECT] }), /forbidden_literal/);
  assert.throws(() => assertPublicSafe({ q: () => 1 }), /non_json_value/);
  const cyclic: Record<string, unknown> = {};
  cyclic.self = cyclic;
  assert.ok(findPublicUnsafe(cyclic).some(finding => finding.startsWith('non_json_value')));
  assert.deepEqual(findPublicUnsafe('plain public text'), []);
  const message = findPublicUnsafe({ 'a@b.example': 1 }).join();
  assert.equal(message.includes('a@b.example'), false, 'key text is not echoed');
});
