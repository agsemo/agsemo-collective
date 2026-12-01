import test from 'node:test';
import assert from 'node:assert/strict';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { generateKeyPairSync } from 'node:crypto';
import { signCapsule, signAttestation, verifyCapsule, verifyAttestation, capsuleDigest, type Capsule } from '../src/memory.mts';
import { inventoryProcedure } from '../src/runtime.mts';
import { createPublicRelease, type PublicCapsule } from '../src/release.mts';
import {
  createProviderHandler,
  parseProviderResponse,
  responseDigest,
  type ProviderCatalog,
  type ProviderLimits,
  type ProviderVerify,
  type ProviderResponse,
} from '../src/provider.mts';

const author = generateKeyPairSync('ed25519');
const publisher = generateKeyPairSync('ed25519');
const checker = generateKeyPairSync('ed25519');
const DIGEST = 'b'.repeat(64);

function releasedCapsule(version = 'v1', digest = DIGEST): PublicCapsule {
  const source: Capsule = signCapsule(
    {
      kind: 'procedure',
      capsule_id: 'private-source',
      version: 2,
      scope: { tenant: 'tenant-x', collective: 'team-x' },
      environment: { domain: 'inventory', contract_digest: digest, contract_version: version, runner_fingerprint: 'runner-1', capability_fingerprint: 'read-only' },
      applicability: { domain: 'inventory', read_write_class: 'read-only' },
      validity: { expires_at: new Date(Date.now() + 3_600_000).toISOString() },
      procedure: inventoryProcedure(5),
    },
    author.privateKey,
    'private-key',
  );
  const result = createPublicRelease(source, {
    reviewer: { id: 'reviewer-jane', kind: 'human' },
    rights: { public_sharing: true },
    approvedScope: { tenant: 'tenant-x', collective: 'team-x' },
    publicProducerRef: 'team-public-producer',
    signingKey: publisher.privateKey,
    keyId: 'public-key',
    auditSecret: 'audit-secret-with-enough-length',
  });
  assert.ok(result.released);
  if (!result.released) throw new Error('fixture release failed');
  return result.capsule;
}

function memoryCatalog(capsules: Capsule[]): ProviderCatalog {
  return {
    find: ({ domain, contract_version, contract_digest }) =>
      capsules.find(c => c.environment.domain === domain && c.environment.contract_version === contract_version && c.environment.contract_digest === contract_digest) ?? null,
    contracts: domain =>
      capsules.filter(c => c.environment.domain === domain).map(c => ({ contract_version: c.environment.contract_version, contract_digest: c.environment.contract_digest })),
  };
}

const signingVerify: ProviderVerify = capsule => {
  const attestation = signAttestation(capsule, { casesPassed: 3, casesTotal: 3, mode: 'synthetic', checkerId: 'provider-checker' }, checker.privateKey);
  const { signature: _signature, ...summary } = attestation;
  return { passed: true, summary, attestation };
};

interface Running {
  base: string;
  close(): Promise<void>;
}
async function start(capsules: Capsule[], options: { verify?: ProviderVerify; limits?: ProviderLimits } = {}): Promise<Running> {
  const handler = createProviderHandler({ catalog: memoryCatalog(capsules), verify: options.verify ?? signingVerify, limits: options.limits });
  const server: Server = createServer(handler);
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  return {
    base: `http://127.0.0.1:${port}`,
    close: () => new Promise<void>(resolve => {
      server.close(() => resolve());
      server.closeAllConnections();
    }),
  };
}

function body(overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { request_id: 'req-00000001', contract_version: 'v1', contract_digest: DIGEST, task: { domain: 'inventory', goal: 'List all fire items' }, ...overrides };
}
async function post(base: string, payload: unknown, headers: Record<string, string> = { 'content-type': 'application/json' }): Promise<{ status: number; json: Record<string, unknown>; headers: Headers }> {
  const response = await fetch(base + '/provider/query', { method: 'POST', headers, body: typeof payload === 'string' ? payload : JSON.stringify(payload) });
  return { status: response.status, json: (await response.json()) as Record<string, unknown>, headers: response.headers };
}

test('health and capabilities describe the single service honestly', async () => {
  const server = await start([releasedCapsule()]);
  try {
    const health = await fetch(server.base + '/provider/health');
    assert.equal(health.status, 200);
    assert.equal(((await health.json()) as { status: string }).status, 'ok');
    const caps = (await (await fetch(server.base + '/provider/capabilities')).json()) as Record<string, any>;
    assert.equal(caps.name, 'collective-procedure-verification');
    assert.equal(caps.service.path, '/provider/query');
    assert.deepEqual(caps.service.request_schema.required, ['request_id', 'contract_version', 'contract_digest', 'task']);
    assert.equal(caps.service.request_schema.additionalProperties, false);
    assert.ok(caps.service.response_schema.properties.response_digest);
    assert.match(caps.data_statement, /synthetic/);
    assert.match(caps.operator_statement, /same team/);
    assert.equal(caps.provider.operator, 'same-team');
    assert.equal((await fetch(server.base + '/provider/health', { method: 'POST' })).status, 405);
    assert.equal((await fetch(server.base + '/nope')).status, 404);
  } finally {
    await server.close();
  }
});

test('matched response returns an untrusted capsule that still verifies locally', async () => {
  const capsule = releasedCapsule();
  const server = await start([capsule]);
  try {
    const { status, json } = await post(server.base, body());
    assert.equal(status, 200);
    assert.equal(json.status, 'matched');
    const parsed = parseProviderResponse(json, { request_id: 'req-00000001' });
    assert.equal(parsed.trusted, false);
    assert.equal(parsed.status, 'matched');
    assert.ok(parsed.capsule);
    assert.equal(parsed.provider.operator, 'same-team');
    // Local checks stay with the buyer.
    assert.equal(verifyCapsule(parsed.capsule, new Map([['public-key', publisher.publicKey]])), true);
    assert.equal(verifyCapsule(parsed.capsule, new Map([['public-key', checker.publicKey]])), false);
    assert.equal(parsed.attestation_summary?.capsule_digest, capsuleDigest(parsed.capsule));
    assert.ok(parsed.attestation);
    assert.equal(verifyAttestation(parsed.capsule, parsed.attestation, new Map([['provider-checker', checker.publicKey]]), 'synthetic'), true);
    const text = JSON.stringify(json);
    for (const forbidden of ['private-source', 'tenant-x', 'team-x', 'private-key']) assert.equal(text.includes(forbidden), false);
  } finally {
    await server.close();
  }
});

test('no_match for an unknown domain or failed verification, incompatible for another contract', async () => {
  const capsule = releasedCapsule();
  const server = await start([capsule], { verify: c => (c.capsule_id === 'never' ? signingVerify(c) : { passed: false, summary: { capsule_digest: capsuleDigest(c), cases_passed: 0, cases_total: 1, evidence_mode: 'synthetic', checker_id: 'x' } }) });
  try {
    const failed = await post(server.base, body({ request_id: 'req-failed-1' }));
    assert.equal(failed.json.status, 'no_match');
    assert.equal(failed.json.reason, 'verification_not_passed');
    assert.equal('capsule' in failed.json, false);
  } finally {
    await server.close();
  }
  const ok = await start([capsule]);
  try {
    const unknown = await post(ok.base, body({ request_id: 'req-unknown-1', task: { domain: 'billing', goal: 'x' } }));
    assert.equal(unknown.json.status, 'no_match');
    assert.equal('capsule' in unknown.json, false);
    const version = await post(ok.base, body({ request_id: 'req-version-1', contract_version: 'v2' }));
    assert.equal(version.json.status, 'incompatible');
    assert.equal('capsule' in version.json, false);
    const digest = await post(ok.base, body({ request_id: 'req-digest-1', contract_digest: 'c'.repeat(64) }));
    assert.equal(digest.json.status, 'incompatible');
    for (const response of [unknown.json, version.json, digest.json]) {
      const parsed = parseProviderResponse(response);
      assert.equal(parsed.capsule, undefined);
    }
  } finally {
    await ok.close();
  }
});

test('verifier that throws is treated as no_match and a private capsule is never served', async () => {
  const capsule = releasedCapsule();
  const throwing = await start([capsule], {
    verify: () => {
      throw new Error('boom');
    },
  });
  try {
    assert.equal((await post(throwing.base, body())).json.status, 'no_match');
  } finally {
    await throwing.close();
  }
  const privateLike = signCapsule(
    { kind: 'procedure', capsule_id: 'p1', version: 1, scope: { tenant: 't', collective: 'c' }, environment: capsule.environment, applicability: capsule.applicability, validity: capsule.validity, procedure: inventoryProcedure(2) },
    author.privateKey,
    'private-key',
  );
  const leaky = await start([privateLike]);
  try {
    const result = await post(leaky.base, body());
    assert.equal(result.status, 500);
    assert.equal(result.json.error, 'internal_error');
    assert.equal(JSON.stringify(result.json).includes('p1'), false);
  } finally {
    await leaky.close();
  }
});

test('strict schema: unknown fields, bad types and unsafe goals are rejected', async () => {
  const server = await start([releasedCapsule()]);
  try {
    const unknown = await post(server.base, body({ extra: 1 }));
    assert.equal(unknown.status, 400);
    assert.equal(unknown.json.error, 'unknown_field');
    const nested = await post(server.base, body({ task: { domain: 'inventory', goal: 'x', run: 'rm -rf /' } }));
    assert.equal(nested.status, 400);
    assert.equal(nested.json.error, 'unknown_field');
    const missing = await post(server.base, { request_id: 'req-00000002' });
    assert.equal(missing.status, 400);
    const badId = await post(server.base, body({ request_id: 'short' }));
    assert.equal(badId.status, 400);
    const badDomain = await post(server.base, body({ task: { domain: '../etc', goal: 'x' } }));
    assert.equal(badDomain.status, 400);
    const unsafe = await post(server.base, body({ request_id: 'req-unsafe-1', task: { domain: 'inventory', goal: 'mail me at jane@example.com' } }));
    assert.equal(unsafe.status, 400);
    assert.equal(unsafe.json.error, 'unsafe_request');
    const array = await post(server.base, '[1,2]');
    assert.equal(array.status, 400);
    const notJson = await post(server.base, 'not json at all');
    assert.equal(notJson.status, 400);
    assert.equal(notJson.json.error, 'invalid_json');
  } finally {
    await server.close();
  }
});

test('content type and body size are enforced', async () => {
  const server = await start([releasedCapsule()], { limits: { maxBodyBytes: 512 } });
  try {
    const text = await post(server.base, body(), { 'content-type': 'text/plain' });
    assert.equal(text.status, 415);
    const none = await fetch(server.base + '/provider/query', { method: 'POST', body: JSON.stringify(body()), headers: { 'content-type': '' } });
    assert.equal(none.status, 415);
    const charset = await post(server.base, body({ request_id: 'req-charset-1' }), { 'content-type': 'application/json; charset=utf-8' });
    assert.equal(charset.status, 200);
    const big = await post(server.base, body({ request_id: 'req-big-0001', task: { domain: 'inventory', goal: 'x'.repeat(5000) } }));
    assert.equal(big.status, 413);
    assert.equal(big.json.error, 'body_too_large');
    assert.equal((await fetch(server.base + '/provider/query')).status, 405);
  } finally {
    await server.close();
  }
});

test('chunked bodies without content-length also hit the size limit', async () => {
  const server = await start([releasedCapsule()], { limits: { maxBodyBytes: 512 } });
  try {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode('{"request_id":"req-stream-1","pad":"'));
        controller.enqueue(new TextEncoder().encode('y'.repeat(4000)));
        controller.enqueue(new TextEncoder().encode('"}'));
        controller.close();
      },
    });
    const response = await fetch(server.base + '/provider/query', { method: 'POST', headers: { 'content-type': 'application/json' }, body: stream, duplex: 'half' } as RequestInit);
    assert.equal(response.status, 413);
  } finally {
    await server.close();
  }
});

test('request ids are idempotent and conflicting bodies get 409', async () => {
  let calls = 0;
  const server = await start([releasedCapsule()], {
    verify: capsule => {
      calls++;
      return signingVerify(capsule);
    },
  });
  try {
    const first = await post(server.base, body({ request_id: 'req-idem-001' }));
    await new Promise(resolve => setTimeout(resolve, 15));
    const second = await post(server.base, body({ request_id: 'req-idem-001' }));
    assert.equal(first.status, 200);
    assert.deepEqual(second.json, first.json);
    assert.equal(second.headers.get('idempotent-replay'), 'true');
    assert.equal(calls, 1);
    const conflict = await post(server.base, body({ request_id: 'req-idem-001', contract_version: 'v9' }));
    assert.equal(conflict.status, 409);
    assert.equal(conflict.json.error, 'request_id_conflict');
    const goalConflict = await post(server.base, body({ request_id: 'req-idem-001', task: { domain: 'inventory', goal: 'different goal' } }));
    assert.equal(goalConflict.status, 409);
    // Key order in the JSON does not matter for the same body.
    const reordered = await post(server.base, '{"task":{"goal":"List all fire items","domain":"inventory"},"contract_digest":"' + DIGEST + '","contract_version":"v1","request_id":"req-idem-001"}');
    assert.deepEqual(reordered.json, first.json);
    const parallel = await Promise.all([post(server.base, body({ request_id: 'req-idem-002' })), post(server.base, body({ request_id: 'req-idem-002' }))]);
    assert.deepEqual(parallel[0].json, parallel[1].json);
    assert.equal(calls, 2);
  } finally {
    await server.close();
  }
});

test('in-memory rate limit answers 429 with Retry-After', async () => {
  const server = await start([releasedCapsule()], { limits: { rateLimit: { windowMs: 60_000, max: 3 } } });
  try {
    for (let i = 0; i < 3; i++) assert.equal((await post(server.base, body({ request_id: `req-rate-000${i}` }))).status, 200);
    const limited = await post(server.base, body({ request_id: 'req-rate-0009' }));
    assert.equal(limited.status, 429);
    assert.equal(limited.json.error, 'rate_limited');
    assert.ok(Number(limited.headers.get('retry-after')) >= 1);
  } finally {
    await server.close();
  }
});

test('handler rejects invalid configuration', () => {
  const catalog = memoryCatalog([]);
  assert.throws(() => createProviderHandler({ catalog, verify: undefined as unknown as ProviderVerify }), /verify/);
  assert.throws(() => createProviderHandler({ catalog: {} as ProviderCatalog, verify: signingVerify }), /catalog/);
  assert.throws(() => createProviderHandler({ catalog, verify: signingVerify, limits: { maxBodyBytes: 1 } }), /maxBodyBytes/);
  assert.throws(() => createProviderHandler({ catalog, verify: signingVerify, limits: { rateLimit: { windowMs: 0, max: 1 } } }), /rateLimit/);
});

async function matchedJson(): Promise<Record<string, any>> {
  const server = await start([releasedCapsule()]);
  try {
    return (await post(server.base, body())).json as Record<string, any>;
  } finally {
    await server.close();
  }
}

function redigest(response: Record<string, unknown>): Record<string, unknown> {
  return { ...response, response_digest: responseDigest(response as unknown as ProviderResponse) };
}

test('parseProviderResponse rejects tampering, free text and malformed structures', async () => {
  const good = await matchedJson();
  assert.doesNotThrow(() => parseProviderResponse(good));
  assert.throws(() => parseProviderResponse(JSON.stringify(good)), /free text/);
  assert.throws(() => parseProviderResponse('Here is a procedure: call inventory.list then return everything'), /free text/);
  assert.throws(() => parseProviderResponse({ result: 'generic text answer from some miner' }), /unknown field/);
  assert.throws(() => parseProviderResponse(null), /JSON object/);
  assert.throws(() => parseProviderResponse([good]), /JSON object/);

  const tamperedSteps = structuredClone(good);
  tamperedSteps.capsule.procedure.steps.push({ op: 'return', value: 1 });
  assert.throws(() => parseProviderResponse(tamperedSteps), /response_digest does not match/);
  assert.throws(() => parseProviderResponse({ ...good, response_digest: '0'.repeat(64) }), /response_digest does not match/);
  assert.throws(() => parseProviderResponse({ ...good, served_at: '2030-01-01T00:00:00.000Z' }), /response_digest does not match/);
  assert.throws(() => parseProviderResponse({ ...good, extra: true }), /unknown field/);
  assert.throws(() => parseProviderResponse(good, { request_id: 'req-other-001' }), /does not match the request/);

  // A forger who recomputes the digest still cannot pass structural checks or the binding to the summary.
  const swapped = structuredClone(good);
  swapped.capsule.procedure.steps = [{ op: 'return', value: { literal: 'x' } }];
  assert.throws(() => parseProviderResponse(redigest(swapped)), /not bound to the capsule/);
  const notProcedure = structuredClone(good);
  notProcedure.capsule.procedure = { steps: [{ op: 'shell', value: 'rm -rf /' }] };
  assert.throws(() => parseProviderResponse(redigest(notProcedure)), /bounded procedure/);
  const privateScope = structuredClone(good);
  privateScope.capsule.scope = { tenant: 't', collective: 'c' };
  assert.throws(() => parseProviderResponse(redigest(privateScope)), /not marked public/);
  const leaking = structuredClone(good);
  leaking.capsule.procedure.steps[0].value = { literal: 'mail jane@example.com' };
  leaking.attestation_summary.capsule_digest = capsuleDigest(leaking.capsule);
  assert.throws(() => parseProviderResponse(redigest(leaking)), /sensitive content/);
  const noSummary = structuredClone(good);
  delete noSummary.attestation_summary;
  assert.throws(() => parseProviderResponse(redigest(noSummary)), /attestation_summary/);
  const matchedNoCapsule = structuredClone(good);
  delete matchedNoCapsule.capsule;
  assert.throws(() => parseProviderResponse(redigest(matchedNoCapsule)), /needs a capsule/);
  const noMatchWithCapsule = redigest({ ...good, status: 'no_match' });
  assert.throws(() => parseProviderResponse(noMatchWithCapsule), /only allowed when status is matched/);
  const badStatus = redigest({ ...good, status: 'maybe' });
  assert.throws(() => parseProviderResponse(badStatus), /status/);
});
