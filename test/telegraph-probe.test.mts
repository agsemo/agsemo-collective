import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {readFileSync, readdirSync} from 'node:fs';
import {
  ALLOWED_HOSTS,
  assertNoSecrets,
  assertReadOnlyUrl,
  probeGet,
  runProbe,
  sanitizeErrorBody,
  sanitizeIntentDetail,
  sanitizeIntentList,
  sanitizeMinerList,
  shapeOf,
  type FetchLike,
} from '../scripts/telegraph-probe.mts';
import {discover} from '../src/telegraph.mts';
import type {JsonFetch} from '../src/wire.mts';

const NODE = 'https://devnode.telegraphprotocol.com';
const BACKEND = 'https://backend.telegraphprotocol.com';

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {status, headers: {'content-type': 'application/json', date: 'Tue, 01 Dec 2026 17:00:00 GMT'}});
}

test('host allowlist accepts documented read endpoints only', () => {
  assert.deepEqual([...ALLOWED_HOSTS], ['devnode.telegraphprotocol.com', 'backend.telegraphprotocol.com']);
  for (const url of [
    `${NODE}/engine/v1/intents`,
    `${NODE}/engine/v1/intents/CHAT_COMPLETION_GENERAL`,
    `${NODE}/api/miners`,
    `${NODE}/api/miners?intent=CHAT_COMPLETION_GENERAL&limit=50`,
    `${NODE}/engine/v1/signal/0xabcdef0123456789`,
    `${BACKEND}/agent/spend?limit=1`,
    `${BACKEND}/engine/escrow/balance`,
  ]) {
    assert.doesNotThrow(() => assertReadOnlyUrl(url), url);
  }
});

test('host allowlist rejects other hosts, schemes, credentials and paid routes', () => {
  const rejected: Array<[string, RegExp]> = [
    ['http://devnode.telegraphprotocol.com/engine/v1/intents', /https required/],
    ['https://example.com/engine/v1/intents', /host not allowed/],
    ['https://devnode.telegraphprotocol.com.example.com/engine/v1/intents', /host not allowed/],
    ['https://user:pw@devnode.telegraphprotocol.com/engine/v1/intents', /credentials/],
    ['https://devnode.telegraphprotocol.com:8443/engine/v1/intents', /credentials, port/],
    [`${NODE}/engine/v1/ask`, /path not allowed/],
    [`${NODE}/engine/v1/ask/123`, /path not allowed/],
    [`${BACKEND}/agent/chat`, /path not allowed/],
    [`${BACKEND}/agent/jobs/abc/cancel`, /path not allowed/],
    [`${NODE}/engine/v1/intents/lower_case`, /path not allowed/],
    [`${NODE}/api/miners?wallet=0x1`, /path not allowed/],
    ['not a url', /invalid url/],
  ];
  for (const [url, message] of rejected) assert.throws(() => assertReadOnlyUrl(url), message, url);
});

test('probeGet builds a GET with manual redirects and never contacts a rejected host', async () => {
  const calls: Array<{url: string; init: RequestInit}> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    calls.push({url, init});
    return jsonResponse({ok: true});
  };
  const result = await probeGet({url: `${NODE}/engine/v1/intents`, fetchImpl});
  assert.equal(calls.length, 1);
  assert.equal(calls[0].init.method, 'GET');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(calls[0].init.body, undefined);
  assert.equal(result.sha256, createHash('sha256').update('{"ok":true}').digest('hex'));
  await assert.rejects(probeGet({url: 'https://example.com/x', fetchImpl}), /host not allowed/);
  assert.equal(calls.length, 1);
});

test('the api key goes only to the backend routes that expect it', async () => {
  const seen: Array<{url: string; authorization: string | undefined}> = [];
  const fetchImpl: FetchLike = async (url, init) => {
    seen.push({url, authorization: (init.headers as Record<string, string>).authorization});
    return jsonResponse({});
  };
  await probeGet({url: `${NODE}/engine/v1/intents`, fetchImpl, apiKey: 'test-key-value'});
  await probeGet({url: `${BACKEND}/agent/spend?limit=1`, fetchImpl, apiKey: 'test-key-value'});
  await probeGet({url: `${BACKEND}/agent/spend?limit=1`, fetchImpl});
  assert.equal(seen[0].authorization, undefined);
  assert.equal(seen[1].authorization, 'Bearer test-key-value');
  assert.equal(seen[2].authorization, undefined);
});

test('redirects are refused rather than followed', async () => {
  for (const status of [301, 302, 307, 308]) {
    const fetchImpl: FetchLike = async () => new Response(null, {status, headers: {location: 'https://example.com/'}});
    await assert.rejects(probeGet({url: `${NODE}/engine/v1/intents`, fetchImpl}), /redirect refused/);
  }
});

test('network failures are reported by code without leaking request details', async () => {
  const fetchImpl: FetchLike = async () => {
    throw new TypeError('fetch failed', {cause: {code: 'ENOTFOUND'}});
  };
  await assert.rejects(probeGet({url: `${BACKEND}/agent/spend`, fetchImpl, apiKey: 'test-key-value'}), (error: Error) => {
    assert.equal(error.message, 'request failed: ENOTFOUND');
    assert.ok(!error.message.includes('test-key-value'));
    return true;
  });
});

test('oversized and non-JSON bodies are handled', async () => {
  const text: FetchLike = async () => new Response('<html>oops</html>', {status: 502});
  const result = await probeGet({url: `${NODE}/engine/v1/intents`, fetchImpl: text});
  assert.equal(result.status, 502);
  assert.equal(result.json, null);
  const huge: FetchLike = async () => new Response('x'.repeat(8 * 1024 * 1024 + 1));
  await assert.rejects(probeGet({url: `${NODE}/engine/v1/intents`, fetchImpl: huge}), /response too large/);
});

test('sanitizers keep schema fields and drop third-party text, urls and addresses', () => {
  const list = sanitizeIntentList({
    count: 1,
    canonical_on_chain: 1,
    with_miners: 1,
    intents: [{intent_name: 'A_GENERAL', miner_count: 3, canonical: true, lifecycle_state: 'active', class: 'judgment', family: 'A', description: 'long text', adapter_registration: {author: '0x' + 'a'.repeat(40)}}],
  }) as {intents: Array<Record<string, unknown>>};
  assert.deepEqual(Object.keys(list.intents[0]).sort(), ['canonical', 'class', 'family', 'intent_name', 'lifecycle_state', 'miner_count']);

  const detail = sanitizeIntentDetail({
    intent_name: 'A_GENERAL',
    miner_count: 1,
    lifecycle: {state: 'active', reasons: []},
    request: {params: [{name: 'message', type: 'string', required: true}]},
    response: {fields: [{name: 'reply', type: 'string'}]},
    onchain: {ready: true},
    wasm: [{address: '0x' + 'b'.repeat(40)}],
    evaluation: {adapter: {author: '0x' + 'c'.repeat(40), url: 'https://elsewhere.example/pkg'}},
    miners: [{id: '7', slug: 'm', compatible: true, mapping: 'none', base_url: 'https://miner.example', description: 'text', wallet_address: '0x' + 'd'.repeat(40)}],
  });
  const serialized = JSON.stringify(detail);
  assert.ok(!serialized.includes('miner.example'));
  assert.ok(!serialized.includes('elsewhere.example'));
  assert.ok(!/0x[0-9a-f]{40}/.test(serialized));
  assert.ok(serialized.includes('"params"'));

  const miners = sanitizeMinerList([{id: 9002, slug: 'x', protocol: 'generic', activation_status: 'active', min_price_usdc: 10000, wallet_address: '0x' + 'e'.repeat(40), description: 'text'}]);
  assert.deepEqual(miners, [{id: '9002', slug: 'x', protocol: 'generic', activation_status: 'active', min_price_usdc: '10000'}]);
  assert.throws(() => sanitizeIntentList({}), /unrecognized/);
  assert.throws(() => sanitizeMinerList({}), /unrecognized/);
});

test('shapeOf keeps key names and types but no values', () => {
  const shape = shapeOf({balance: '12.5', wallet: '0xabc', jobs: [{id: 'j1', costUsd: 0.01}], nested: {flag: true}});
  assert.deepEqual(shape, {balance: 'string', jobs: [{costUsd: 'number', id: 'string'}], nested: {flag: 'boolean'}, wallet: 'string'});
  assert.ok(!JSON.stringify(shape).includes('12.5'));
  assert.deepEqual(sanitizeErrorBody({message: 'Unauthorized', statusCode: 401, extra: 'secret'}), {message: 'Unauthorized', statusCode: 401});
});

test('secret scanner rejects keys, bearer tokens and private-key sized hex', () => {
  assert.throws(() => assertNoSecrets('{"k":"anjoman_abcdefgh12345"}'), /possible secret/);
  assert.throws(() => assertNoSecrets('{"k":"tgk_abcdefgh12345"}'), /possible secret/);
  assert.throws(() => assertNoSecrets('Authorization: Bearer abc.def'), /possible secret/);
  assert.throws(() => assertNoSecrets('0x' + 'f'.repeat(64)), /possible secret/);
  assert.doesNotThrow(() => assertNoSecrets('{"owner":"0x' + 'f'.repeat(40) + '"}'));
});

test('runProbe issues only GET requests, records hashes and survives a failing target', async () => {
  const methods: string[] = [];
  const urls: string[] = [];
  const rawByUrl = new Map<string, string>();
  const fetchImpl: FetchLike = async (url, init) => {
    methods.push(String(init.method));
    urls.push(url);
    if (url.includes('/api/miners')) throw new TypeError('fetch failed', {cause: {code: 'ETIMEDOUT'}});
    if (url.startsWith(BACKEND)) return jsonResponse({message: 'Unauthorized', statusCode: 401}, 401);
    const body = url.endsWith('/engine/v1/intents')
      ? {count: 1, canonical_on_chain: 1, with_miners: 1, intents: [{intent_name: 'CHAT_COMPLETION_GENERAL', miner_count: 2, canonical: true, lifecycle_state: 'active', class: 'judgment', family: 'CHAT_COMPLETION'}]}
      : {intent_name: 'CHAT_COMPLETION_GENERAL', miner_count: 2, lifecycle: {state: 'active', reasons: []}, request: {params: []}, response: {fields: []}, miners: []};
    rawByUrl.set(url, JSON.stringify(body));
    return jsonResponse(body);
  };
  const ticks = [
    new Date('2026-12-01T17:00:00.000Z'),
    new Date('2026-12-01T17:00:01.000Z'),
  ];
  let tick = 0;
  const result = await runProbe({fetchImpl, intents: ['CHAT_COMPLETION_GENERAL'], now: () => ticks[Math.min(tick++, 1)]});
  assert.ok(methods.length >= 4);
  assert.ok(methods.every((method) => method === 'GET'));
  assert.ok(urls.every((url) => ALLOWED_HOSTS.includes(new URL(url).hostname)));
  const list = result.manifest.entries.find((entry) => entry.name === 'intent list');
  assert.equal(list?.raw_sha256, createHash('sha256').update(rawByUrl.get(`${NODE}/engine/v1/intents`) ?? '').digest('hex'));
  const miners = result.manifest.entries.find((entry) => entry.name.startsWith('miners '));
  assert.equal(miners?.ok, false);
  assert.equal(miners?.error, 'request failed: ETIMEDOUT');
  const backend = result.manifest.entries.find((entry) => entry.name.startsWith('backend'));
  assert.equal(backend?.http_status, 401);
  assert.equal(backend?.snapshot_file, 'backend-spend-anonymous.json');
  assert.ok(result.files.has('manifest.json'));
  assert.equal(result.manifest.authenticated, false);
});

test('runProbe refuses to write a snapshot that looks like it carries a secret', async () => {
  const fetchImpl: FetchLike = async () => jsonResponse({count: 1, intents: [{intent_name: 'anjoman_abcdefgh12345', miner_count: 1, canonical: true}]});
  const result = await runProbe({fetchImpl, intents: []});
  const entry = result.manifest.entries[0];
  assert.equal(entry.snapshot_file, null);
  assert.match(entry.error ?? '', /possible secret/);
  assert.equal(result.files.has('intents.json'), false);
});

test('authenticated mode records shapes only and never writes the key', async () => {
  const fetchImpl: FetchLike = async (url) => {
    if (url.includes('/agent/spend')) return jsonResponse({totalUsd: 1.23, jobs: [{id: 'job-private-1', costUsd: 0.01}]});
    if (url.includes('/escrow/balance')) return jsonResponse({effectiveBalance: '5.0'});
    return jsonResponse({intents: []});
  };
  const result = await runProbe({fetchImpl, intents: [], apiKey: 'test-key-value'});
  const all = [...result.files.values()].join('\n');
  assert.ok(!all.includes('test-key-value'));
  assert.ok(!all.includes('job-private-1'));
  assert.ok(!all.includes('1.23'));
  assert.ok(result.files.has('backend-spend-shape.json'));
  assert.ok(result.files.has('backend-escrow-balance-shape.json'));
});

// Contract checks against the sanitized live snapshots committed under test/fixtures/telegraph.
const fixtureDir = new URL('./fixtures/telegraph/', import.meta.url);

function fixture(name: string): {url: string; http_status: number; raw_sha256: string; retrieved_at: string; body: unknown} {
  return JSON.parse(readFileSync(new URL(name, fixtureDir), 'utf8'));
}

function snapshotFetch(): JsonFetch {
  return async (url) => {
    const path = new URL(url).pathname;
    const name = path === '/engine/v1/intents' ? 'intents.json' : `intent-${path.split('/').pop()}.json`;
    return {ok: true, status: 200, json: async () => fixture(name).body};
  };
}

test('fixtures are hash-pinned, public-only and free of keys', () => {
  const manifest = JSON.parse(readFileSync(new URL('manifest.json', fixtureDir), 'utf8')) as {entries: Array<{snapshot_file: string | null; raw_sha256: string | null; ok: boolean}>; authenticated: boolean};
  assert.equal(manifest.authenticated, false);
  for (const entry of manifest.entries) {
    if (!entry.snapshot_file) continue;
    assert.equal(fixture(entry.snapshot_file).raw_sha256, entry.raw_sha256);
    assert.match(entry.raw_sha256 ?? '', /^[0-9a-f]{64}$/);
  }
  for (const name of readdirSync(fixtureDir)) {
    const text = readFileSync(new URL(name, fixtureDir), 'utf8');
    assert.doesNotThrow(() => assertNoSecrets(text), name);
    assert.ok(!/0x[0-9a-fA-F]{40}/.test(text), `${name} contains an address`);
  }
});

test('current adapter discovery accepts intents that publish a request schema', async () => {
  const found = await discover({baseUrl: NODE, expectedIntent: 'CHAT_COMPLETION_GENERAL', fetchImpl: snapshotFetch()});
  assert.equal(found.intent, 'CHAT_COMPLETION_GENERAL');
  assert.match(found.snapshotHash, /^[0-9a-f]{64}$/);
});

test('current adapter discovery fails closed for question answering', async () => {
  // The family name is a prefix that is absent from the list; the general intent has no published schema.
  await assert.rejects(discover({baseUrl: NODE, expectedIntent: 'QUESTION_ANSWERING', fetchImpl: snapshotFetch()}), /unverified/);
  await assert.rejects(discover({baseUrl: NODE, expectedIntent: 'QUESTION_ANSWERING_GENERAL', fetchImpl: snapshotFetch()}), /intent schema unverified/);
});
