import assert from 'node:assert/strict';
import {createServer} from 'node:http';
import type {Server} from 'node:http';
import type {AddressInfo} from 'node:net';
import test from 'node:test';
import {
  CATEGORIES,
  canonicalJson,
  contractDigest,
  contractDocument,
  createInventoryHttpHandler,
  createInventoryService,
  environmentFor,
  expectedRecords,
  generateInventory,
  inventoryProcedureV2,
  registryFor,
  verifyV2Result,
} from '../src/inventory-api.mts';
import {
  executeProcedure,
  inventoryProcedure,
  inventoryRegistry,
  verifyInventoryResult,
} from '../src/runtime.mts';
import type {InventoryApi, Registry} from '../src/runtime.mts';
import {isApplicable} from '../src/memory.mts';
import type {Capsule} from '../src/memory.mts';

const PAGE_SIZES = [1, 2, 3, 7, 10, 100];

async function exportV1(items: ReturnType<typeof generateInventory>, pageSize: number, category: string) {
  const service = createInventoryService({version: 'v1', items, pageSize});
  const output = await executeProcedure({
    capsule: inventoryProcedure(200),
    input: {category},
    registry: registryFor(service),
    limits: {maxToolCalls: 500},
  });
  return output;
}

async function exportV2(items: ReturnType<typeof generateInventory>, pageSize: number, kind: string) {
  const service = createInventoryService({version: 'v2', items, pageSize});
  return executeProcedure({
    capsule: inventoryProcedureV2(200),
    input: {kind},
    registry: registryFor(service),
    limits: {maxToolCalls: 500},
  });
}

test('generator is deterministic for a seed and uses the three categories', () => {
  const a = generateInventory({seed: 42, count: 30, prefix: 'src'});
  const b = generateInventory({seed: 42, count: 30, prefix: 'src'});
  assert.deepEqual(a, b);
  assert.equal(a.length, 30);
  assert.equal(new Set(a.map((row) => row.id)).size, 30);
  assert.ok(a.every((row) => row.id.startsWith('src-') && (CATEGORIES as readonly string[]).includes(row.category)));
  assert.ok(a.every((row) => Number.isSafeInteger(row.value)));
  for (const category of CATEGORIES) {
    assert.ok(a.some((row) => row.category === category));
  }
  assert.deepEqual(generateInventory({seed: 'alpha'}), generateInventory({seed: 'alpha'}));
});

test('different seeds give different ids, counts and order', () => {
  const sets = [1, 2, 3, 4, 5, 6, 7, 8].map((seed) => generateInventory({seed}));
  const counts = new Set(sets.map((rows) => rows.length));
  assert.ok(counts.size > 1, 'dataset size depends on the seed');
  assert.ok(sets.every((rows) => rows.length >= 12 && rows.length <= 48));
  const first = generateInventory({seed: 1, count: 20});
  const second = generateInventory({seed: 2, count: 20});
  assert.notDeepEqual(first.map((row) => row.id), second.map((row) => row.id));
  assert.notDeepEqual(first.map((row) => row.id), [...first.map((row) => row.id)].sort(), 'order is not sorted by id');
  const idsOfFirst = new Set(first.map((row) => row.id));
  assert.ok(second.every((row) => !idsOfFirst.has(row.id)), 'ids do not collide across these seeds');
});

test('generator rejects invalid inputs', () => {
  assert.throws(() => generateInventory({seed: 1.5}), /Invalid seed/);
  assert.throws(() => generateInventory({seed: ''}), /Invalid seed/);
  assert.throws(() => generateInventory({seed: 1, count: -1}), /Invalid count/);
  assert.throws(() => generateInventory({seed: 1, count: 10001}), /Invalid count/);
  assert.throws(() => generateInventory({seed: 1, count: 2.5}), /Invalid count/);
  assert.throws(() => generateInventory({seed: 1, prefix: '../x'}), /Invalid prefix/);
  assert.deepEqual(generateInventory({seed: 1, count: 0}), []);
});

test('full export through v1 equals the oracle for several page sizes and seeds', async () => {
  for (const seed of [3, 11, 'seed-x']) {
    const items = generateInventory({seed, prefix: 'v1'});
    for (const pageSize of PAGE_SIZES) {
      for (const category of CATEGORIES) {
        const {result, trace} = await exportV1(items, pageSize, category);
        const records = result as unknown[];
        assert.deepEqual([...(records as Array<{id: string}>)].sort((x, y) => (x.id < y.id ? -1 : 1)), expectedRecords(items, category));
        assert.equal(trace.calls, Math.max(1, Math.ceil(items.length / pageSize)) + 1);
        const verdict = verifyInventoryResult({result: {category, records}, sourceItems: items, category});
        assert.equal(verdict.passed, true);
      }
    }
  }
});

test('v1 service is compatible with the runtime fixture registry and cursor semantics', async () => {
  const items = generateInventory({seed: 9, count: 17});
  const service = createInventoryService({version: 'v1', items, pageSize: 4});
  const output = await executeProcedure({
    capsule: inventoryProcedure(20),
    input: {category: 'water'},
    registry: inventoryRegistry(service as InventoryApi),
  });
  assert.equal(verifyInventoryResult({result: {category: 'water', records: output.result}, sourceItems: items, category: 'water'}).passed, true);
  const first = await service.list();
  assert.equal(first.data.length, 4);
  assert.equal(first.version, 'v1');
  assert.equal(typeof first.next_cursor, 'string');
  const last = await service.list({cursor: Buffer.from('16').toString('base64url')});
  assert.equal(last.data.length, 1);
  assert.equal(last.next_cursor, null);
});

test('full export through v2 equals the oracle for several page sizes and seeds', async () => {
  for (const seed of [3, 11, 'seed-x']) {
    const items = generateInventory({seed, prefix: 'v2'});
    for (const pageSize of PAGE_SIZES) {
      for (const kind of CATEGORIES) {
        const {result, trace} = await exportV2(items, pageSize, kind);
        const verdict = verifyV2Result({result: {kind, records: result}, sourceItems: items, kind});
        assert.equal(verdict.passed, true, `seed ${seed}, page size ${pageSize}, kind ${kind}`);
        assert.equal(trace.calls, Math.max(1, Math.ceil(items.length / pageSize)) + 1);
      }
    }
  }
});

test('v2 rows use kind and amount and paginate by page number', async () => {
  const items = generateInventory({seed: 5, count: 7});
  const service = createInventoryService({version: 'v2', items, pageSize: 3});
  const one = await service.page({page: 1});
  assert.equal(one.version, 'v2');
  assert.equal(one.page, 1);
  assert.equal(one.total_pages, 3);
  assert.equal(one.next_page, 2);
  assert.deepEqual(Object.keys(one.items[0]).sort(), ['amount', 'id', 'kind']);
  const three = await service.page({page: 3});
  assert.equal(three.items.length, 1);
  assert.equal(three.next_page, null);
  const empty = createInventoryService({version: 'v2', items: [], pageSize: 3});
  assert.deepEqual(await empty.page({page: 1}), {items: [], page: 1, total_pages: 1, next_page: null, version: 'v2'});
});

test('a v1 procedure on a v2 service is refused or wrong, never a pass', async () => {
  const items = generateInventory({seed: 21, count: 25});
  const v2 = createInventoryService({version: 'v2', items, pageSize: 4});

  // The v2 registry does not contain the v1 operations at all.
  await assert.rejects(
    executeProcedure({capsule: inventoryProcedure(20), input: {category: 'fire'}, registry: registryFor(v2)}),
    /Operation not allowlisted/,
  );

  // The runtime fixture registry bound to a v2 service has nothing to call.
  await assert.rejects(
    executeProcedure({
      capsule: inventoryProcedure(20),
      input: {category: 'fire'},
      registry: inventoryRegistry(v2 as unknown as InventoryApi),
    }),
    /list is not a function/,
  );

  // A naive adapter that forwards the v1 operation names to v2 gets a response without `data`.
  const adapter: Registry = {
    'inventory.list': async () => (await v2.page({page: 1})) as never,
    'inventory.filter': (params) => params as never,
  };
  await assert.rejects(
    executeProcedure({capsule: inventoryProcedure(20), input: {category: 'fire'}, registry: adapter}),
    /append requires arrays/,
  );

  // Even rows that do slip through are judged wrong: v2 rows have no category.
  const v2Rows = (await v2.page({page: 1})).items;
  const verdict = verifyInventoryResult({
    result: {category: 'fire', records: v2Rows},
    sourceItems: items,
    category: 'fire',
  });
  assert.equal(verdict.passed, false);
});

test('a v2 procedure on a v1 service is refused as well', async () => {
  const items = generateInventory({seed: 22, count: 12});
  const v1 = createInventoryService({version: 'v1', items, pageSize: 5});
  await assert.rejects(
    executeProcedure({capsule: inventoryProcedureV2(20), input: {kind: 'fire'}, registry: registryFor(v1)}),
    /Operation not allowlisted/,
  );
});

test('v2 verification rejects wrong, incomplete and duplicated results', async () => {
  const items = generateInventory({seed: 30, count: 24});
  const {result} = await exportV2(items, 5, 'fire');
  const records = result as Array<{id: string; kind: string; amount: number}>;
  assert.ok(records.length >= 2);
  const check = (candidate: unknown, kind = 'fire') => verifyV2Result({result: candidate, sourceItems: items, kind});
  assert.equal(check({kind: 'fire', records}).passed, true);
  assert.equal(check({kind: 'fire', records: records.slice(1)}).passed, false);
  assert.equal(check({kind: 'fire', records: [...records, records[0]]}).passed, false);
  assert.equal(check({kind: 'fire', records: records.map((r, i) => (i === 0 ? {...r, amount: r.amount + 1} : r))}).passed, false);
  assert.equal(check({kind: 'water', records}, 'water').passed, false);
  assert.equal(check({kind: 'fire', records: records.map(({id, kind}) => ({id, category: kind}))}).reason, 'invalid-records');
  assert.equal(check({kind: 'fire', records: records.map((r) => ({...r, extra: 1}))}).reason, 'invalid-records');
  assert.equal(check('nope').reason, 'invalid-input');
  assert.equal(check({kind: 'earth', records}, 'fire').passed, false, 'result label must match the requested kind');
});

test('contract digests differ between versions and are stable', () => {
  assert.notEqual(contractDigest('v1'), contractDigest('v2'));
  assert.equal(contractDigest('v1'), contractDigest('v1'));
  assert.match(contractDigest('v2'), /^[0-9a-f]{64}$/);
  const document = contractDocument('v1');
  const reordered = Object.fromEntries(Object.entries(document).reverse());
  assert.equal(canonicalJson(document), canonicalJson(reordered));
  // The returned document is a copy: mutating it does not change the digest.
  (document as Record<string, unknown>).version = 'tampered';
  assert.equal(contractDigest('v1'), contractDigest('v1'));
  assert.equal(contractDocument('v1').version, 'v1');
  assert.throws(() => contractDigest('v3' as never), /Unknown contract version/);
});

test('contract documents describe operations, pagination and snapshot consistency', () => {
  const v1 = contractDocument('v1') as Record<string, any>;
  const v2 = contractDocument('v2') as Record<string, any>;
  assert.equal(v1.pagination.style, 'cursor');
  assert.equal(v2.pagination.style, 'page-number');
  assert.deepEqual(v1.operations.map((op: {id: string}) => op.id), ['inventory.list', 'inventory.filter']);
  assert.deepEqual(v2.operations.map((op: {id: string}) => op.id), ['inventory.page', 'inventory.filter_kind']);
  for (const document of [v1, v2]) {
    assert.equal(document.synthetic, true);
    assert.equal(document.read_write_class, 'read-only');
    assert.ok(document.operations.every((op: {access: string}) => op.access === 'read-only'));
    assert.match(document.snapshot_consistency, /immutable snapshot/);
  }
  assert.deepEqual(Object.keys(v1.row), ['id', 'category', 'value']);
  assert.deepEqual(Object.keys(v2.row), ['id', 'kind', 'amount']);
});

test('environmentFor returns the fingerprint the memory module expects', () => {
  const v1 = environmentFor('v1');
  const v2 = environmentFor('v2');
  assert.deepEqual(Object.keys(v1).sort(), [
    'capability_fingerprint',
    'contract_digest',
    'contract_version',
    'domain',
    'read_write_class',
    'runner_fingerprint',
  ]);
  assert.equal(v1.domain, 'inventory');
  assert.equal(v1.runner_fingerprint, 'bounded-dsl-v1');
  assert.equal(v1.read_write_class, 'read-only');
  assert.equal(v1.contract_digest, contractDigest('v1'));
  assert.equal(v2.contract_version, 'v2');
  assert.notEqual(v1.capability_fingerprint, v2.capability_fingerprint);
  assert.notEqual(v1.contract_digest, v2.contract_digest);
  assert.deepEqual(environmentFor('v1'), v1);
  assert.throws(() => environmentFor('v9' as never), /Unknown contract version/);
});

test('a capsule for one version is not applicable to the other version context', () => {
  const capsule = {
    environment: environmentFor('v1'),
    applicability: {domain: 'inventory', read_write_class: 'read-only'},
    validity: {expires_at: new Date(Date.now() + 3600000).toISOString()},
  } as unknown as Capsule;
  assert.equal(isApplicable(capsule, environmentFor('v1')), true);
  assert.equal(isApplicable(capsule, environmentFor('v2')), false);
});

test('registry exposes only the read-only operations of its version', () => {
  const items = generateInventory({seed: 1, count: 5});
  const v1 = registryFor(createInventoryService({version: 'v1', items, pageSize: 2}));
  const v2 = registryFor(createInventoryService({version: 'v2', items, pageSize: 2}));
  assert.deepEqual(Object.keys(v1).sort(), ['inventory.filter', 'inventory.list']);
  assert.deepEqual(Object.keys(v2).sort(), ['inventory.filter_kind', 'inventory.page']);
  for (const name of ['inventory.write', 'inventory.delete', 'shell.exec', 'constructor', '__proto__', 'inventory.page']) {
    assert.equal(Object.hasOwn(v1, name), false, name);
  }
  for (const name of ['inventory.write', 'inventory.list', 'inventory.filter', 'toString']) {
    assert.equal(Object.hasOwn(v2, name), false, name);
  }
  assert.throws(() => registryFor({version: 'v3'} as never), /Unknown inventory service/);
});

test('invalid parameters are rejected strictly by v1 operations', async () => {
  const items = generateInventory({seed: 2, count: 9});
  const service = createInventoryService({version: 'v1', items, pageSize: 4});
  const registry = registryFor(service);
  const list = registry['inventory.list'];
  const filter = registry['inventory.filter'];
  await assert.rejects(async () => list({cursor: 5} as never), /Invalid cursor/);
  await assert.rejects(async () => list({cursor: 'not a cursor'}), /Invalid cursor/);
  await assert.rejects(async () => list({cursor: ''}), /Invalid cursor/);
  await assert.rejects(async () => list({cursor: Buffer.from('-1').toString('base64url')}), /Invalid cursor/);
  await assert.rejects(async () => list({cursor: Buffer.from('10').toString('base64url')}), /Invalid cursor/);
  await assert.rejects(async () => list({cursor: Buffer.from('1.5').toString('base64url')}), /Invalid cursor/);
  await assert.rejects(async () => list({cursor: Buffer.from('01').toString('base64url')}), /Invalid cursor/);
  await assert.rejects(async () => list({cursor: null, limit: 1}), /Invalid parameters/);
  await assert.rejects(async () => list('x' as never), /Invalid parameters/);
  await assert.rejects(async () => list([] as never), /Invalid parameters/);
  await assert.rejects(async () => list(null as never), /Invalid parameters/);
  assert.equal((await list({cursor: Buffer.from('9').toString('base64url')}) as {data: unknown[]}).data.length, 0);
  await assert.rejects(async () => filter({rows: [], category: 3}), /Invalid category/);
  await assert.rejects(async () => filter({rows: 'x', category: 'fire'}), /Invalid rows/);
  await assert.rejects(async () => filter({rows: [{id: 1, category: 'fire', value: 1}], category: 'fire'}), /Invalid rows/);
  await assert.rejects(async () => filter({rows: [], category: 'fire', extra: true}), /Invalid parameters/);
  await assert.rejects(service.list({limit: 0}), /Invalid limit/);
  await assert.rejects(service.list({limit: 101}), /Invalid limit/);
  await assert.rejects(service.list({limit: 1.5}), /Invalid limit/);
});

test('invalid parameters are rejected strictly by v2 operations', async () => {
  const items = generateInventory({seed: 2, count: 9});
  const service = createInventoryService({version: 'v2', items, pageSize: 4});
  const registry = registryFor(service);
  const page = registry['inventory.page'];
  const filter = registry['inventory.filter_kind'];
  for (const bad of [0, -1, 4, 1.5, Number.NaN, Number.POSITIVE_INFINITY, '1', null, undefined]) {
    await assert.rejects(async () => page({page: bad} as never), /Invalid page/, String(bad));
  }
  await assert.rejects(async () => page({} as never), /Invalid page/);
  await assert.rejects(async () => page({page: 1, cursor: null}), /Invalid parameters/);
  await assert.rejects(async () => page(1 as never), /Invalid parameters/);
  await assert.rejects(async () => filter({rows: [], kind: 7}), /Invalid kind/);
  await assert.rejects(async () => filter({rows: [{id: 'a', category: 'fire', value: 1}], kind: 'fire'}), /Invalid rows/);
  await assert.rejects(async () => filter({rows: [], kind: 'fire', category: 'fire'}), /Invalid parameters/);
  assert.deepEqual(await filter({rows: [{id: 'a', kind: 'fire', amount: 1}, {id: 'b', kind: 'water', amount: 2}], kind: 'fire'}), [{id: 'a', kind: 'fire', amount: 1}]);
});

test('service construction validates items, version and page size', () => {
  const items = generateInventory({seed: 4, count: 5});
  assert.throws(() => createInventoryService({version: 'v3' as never, items, pageSize: 2}), /Unknown contract version/);
  assert.throws(() => createInventoryService({version: 'v1', items, pageSize: 0}), /Invalid page size/);
  assert.throws(() => createInventoryService({version: 'v1', items, pageSize: 101}), /Invalid page size/);
  assert.throws(() => createInventoryService({version: 'v1', items, pageSize: 1.5}), /Invalid page size/);
  assert.throws(() => createInventoryService({version: 'v1', items: 'x' as never, pageSize: 2}), /Invalid items/);
  assert.throws(() => createInventoryService({version: 'v1', items: [items[0], items[0]], pageSize: 2}), /Invalid items/);
  assert.throws(() => createInventoryService({version: 'v1', items: [{id: 'a', category: 'fire'} as never], pageSize: 2}), /Invalid items/);
});

test('service copies its input and returns copies', async () => {
  const items = generateInventory({seed: 6, count: 6});
  const service = createInventoryService({version: 'v1', items, pageSize: 3});
  const before = await service.list();
  items[0].value = 999;
  before.data[0].value = 12345;
  const after = await service.list();
  assert.notEqual(after.data[0].value, 999);
  assert.notEqual(after.data[0].value, 12345);
});

async function withServer(handler: ReturnType<typeof createInventoryHttpHandler>, body: (base: string) => Promise<void>) {
  const server: Server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const {port} = server.address() as AddressInfo;
  try {
    await body(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((resolve, reject) => {
      server.close((error) => (error ? reject(error) : resolve()));
      server.closeAllConnections();
    });
  }
}

test('http handler serves both versions on an ephemeral localhost server', async () => {
  const items = generateInventory({seed: 77, count: 14});
  const handler = createInventoryHttpHandler({
    v1: createInventoryService({version: 'v1', items, pageSize: 4}),
    v2: createInventoryService({version: 'v2', items, pageSize: 4}),
  });
  await withServer(handler, async (base) => {
    // Walk v1 by cursor over HTTP.
    const v1Rows: Array<{id: string; category: string; value: number}> = [];
    let cursor: string | null = null;
    let requests = 0;
    do {
      const url: string = cursor === null ? `${base}/inventory/v1/items` : `${base}/inventory/v1/items?cursor=${encodeURIComponent(cursor)}`;
      const response = await fetch(url);
      assert.equal(response.status, 200);
      assert.match(response.headers.get('content-type') ?? '', /application\/json/);
      const page = await response.json() as {data: typeof v1Rows; next_cursor: string | null; version: string};
      assert.equal(page.version, 'v1');
      v1Rows.push(...page.data);
      cursor = page.next_cursor;
      requests++;
    } while (cursor !== null);
    assert.equal(requests, 4);
    assert.deepEqual(v1Rows.filter((row) => row.category === 'fire').sort((x, y) => (x.id < y.id ? -1 : 1)), expectedRecords(items, 'fire'));

    // Walk v2 by page number over HTTP.
    const v2Rows: Array<{id: string; kind: string; amount: number}> = [];
    let page: number | null = 1;
    while (page !== null) {
      const response: Response = await fetch(`${base}/inventory/v2/items?page=${page}`);
      assert.equal(response.status, 200);
      const body = await response.json() as {items: typeof v2Rows; next_page: number | null; version: string};
      assert.equal(body.version, 'v2');
      v2Rows.push(...body.items);
      page = body.next_page;
    }
    const verdict = verifyV2Result({result: {kind: 'water', records: v2Rows.filter((row) => row.kind === 'water')}, sourceItems: items, kind: 'water'});
    assert.equal(verdict.passed, true);

    // Page defaults to 1 and matches the first in-process page.
    const defaulted = await (await fetch(`${base}/inventory/v2/items`)).json() as {page: number};
    assert.equal(defaulted.page, 1);

    // Contract documents carry their digest.
    for (const version of ['v1', 'v2'] as const) {
      const response = await fetch(`${base}/inventory/${version}/contract`);
      assert.equal(response.status, 200);
      const published = await response.json() as {contract: unknown; digest: string};
      assert.equal(published.digest, contractDigest(version));
      assert.deepEqual(published.contract, contractDocument(version));
    }
  });
});

test('http handler is read-only and validates queries strictly', async () => {
  const items = generateInventory({seed: 78, count: 10});
  const handler = createInventoryHttpHandler({
    v1: createInventoryService({version: 'v1', items, pageSize: 4}),
    v2: createInventoryService({version: 'v2', items, pageSize: 4}),
  });
  await withServer(handler, async (base) => {
    const status = async (path: string, init?: RequestInit) => {
      const response = await fetch(`${base}${path}`, init);
      const body = await response.json() as {error?: string};
      assert.match(response.headers.get('content-type') ?? '', /application\/json/);
      return {status: response.status, error: body.error, allow: response.headers.get('allow')};
    };
    for (const method of ['POST', 'PUT', 'DELETE', 'PATCH']) {
      const result = await status('/inventory/v1/items', {method});
      assert.equal(result.status, 405, method);
      assert.equal(result.allow, 'GET');
    }
    assert.equal((await status('/inventory/v1/items?cursor=!!!')).status, 400);
    assert.equal((await status('/inventory/v1/items?cursor=')).status, 400);
    assert.equal((await status('/inventory/v1/items?cursor=MA&cursor=MA')).status, 400);
    assert.equal((await status('/inventory/v1/items?page=1')).status, 400);
    assert.equal((await status('/inventory/v1/items?limit=1000')).status, 400);
    assert.equal((await status('/inventory/v2/items?page=0')).status, 400);
    assert.equal((await status('/inventory/v2/items?page=-1')).status, 400);
    assert.equal((await status('/inventory/v2/items?page=1.5')).status, 400);
    assert.equal((await status('/inventory/v2/items?page=abc')).status, 400);
    assert.equal((await status('/inventory/v2/items?page=99')).status, 400);
    assert.equal((await status('/inventory/v2/items?cursor=MA')).status, 400);
    assert.equal((await status('/inventory/v2/items?page=')).status, 400);
    assert.equal((await status('/inventory/v1/contract?x=1')).status, 400);
    assert.equal((await status('/inventory/v3/items')).status, 404);
    assert.equal((await status('/inventory/v1/items/')).status, 404);
    assert.equal((await status('/inventory/v1/write')).status, 404);
    assert.equal((await status('/')).status, 404);
    assert.equal((await status('/inventory/v1/items')).status, 200);
  });
});

test('http handler only serves versions it was given', async () => {
  const items = generateInventory({seed: 79, count: 6});
  const handler = createInventoryHttpHandler({v2: createInventoryService({version: 'v2', items, pageSize: 3})});
  await withServer(handler, async (base) => {
    assert.equal((await fetch(`${base}/inventory/v1/items`)).status, 404);
    assert.equal((await fetch(`${base}/inventory/v1/contract`)).status, 404);
    assert.equal((await fetch(`${base}/inventory/v2/items`)).status, 200);
  });
  assert.throws(
    () => createInventoryHttpHandler({v1: createInventoryService({version: 'v2', items, pageSize: 3}) as never}),
    /Service version mismatch/,
  );
});
