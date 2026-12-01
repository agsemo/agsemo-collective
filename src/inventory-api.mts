// Synthetic "demo-inventory-api" with two deliberately incompatible contract versions.
//
// v1 uses cursor pagination and rows shaped {id, category, value}.
// v2 uses page-number pagination and rows shaped {id, kind, amount}.
// A procedure written for one version must not silently succeed on the other,
// which is what lets the product demonstrate refusing a capsule on contract drift.
// All data produced here is synthetic.
import {createHash} from 'node:crypto';
import type {IncomingMessage, ServerResponse} from 'node:http';
import type {Json, Procedure, Registry} from './runtime.mts';

export type ContractVersion = 'v1' | 'v2';
export const CONTRACT_VERSIONS: readonly ContractVersion[] = ['v1', 'v2'];
export const CATEGORIES = ['fire', 'water', 'earth'] as const;

export type RowV1 = {id: string; category: string; value: number};
export type RowV2 = {id: string; kind: string; amount: number};
export type PageV1 = {data: RowV1[]; next_cursor: string | null; version: 'v1'};
export type PageV2 = {items: RowV2[]; page: number; total_pages: number; next_page: number | null; version: 'v2'};

export interface InventoryServiceV1 {
  readonly version: 'v1';
  list(params?: {cursor?: string | null; limit?: number}): Promise<PageV1>;
}

export interface InventoryServiceV2 {
  readonly version: 'v2';
  page(params: {page: number}): Promise<PageV2>;
}

export type InventoryService = InventoryServiceV1 | InventoryServiceV2;

export interface EnvironmentFingerprint {
  domain: 'inventory';
  contract_version: ContractVersion;
  contract_digest: string;
  runner_fingerprint: 'bounded-dsl-v1';
  capability_fingerprint: string;
  read_write_class: 'read-only';
}

// Thrown for any caller-supplied value that fails validation; the HTTP layer maps it to 400.
class InvalidParameterError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'InvalidParameterError';
  }
}

const MAX_ITEMS = 10000;
const MAX_PAGE_SIZE = 100;
const ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const PREFIX_PATTERN = /^[a-z][a-z0-9-]{0,23}$/;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

// Rejects non-objects and any key outside the allowlist, so extra fields never pass silently.
function strictParams(params: unknown, allowed: readonly string[]): Record<string, unknown> {
  if (!isPlainObject(params)) {
    throw new InvalidParameterError('Invalid parameters');
  }
  for (const key of Object.keys(params)) {
    if (!allowed.includes(key)) {
      throw new InvalidParameterError('Invalid parameters');
    }
  }
  return params;
}

// ---------------------------------------------------------------------------
// Seeded dataset generator
// ---------------------------------------------------------------------------

function seedToState(seed: number | string): number {
  const valid = typeof seed === 'number'
    ? Number.isSafeInteger(seed)
    : typeof seed === 'string' && seed.length > 0 && seed.length <= 200;
  if (!valid) {
    throw new Error('Invalid seed');
  }
  const digest = createHash('sha256').update(`inventory-seed:${typeof seed}:${String(seed)}`).digest();
  return digest.readUInt32BE(0);
}

// mulberry32: a tiny deterministic PRNG, good enough for synthetic fixtures (not for secrets).
function createRandom(seed: number | string): () => number {
  let state = seedToState(seed);
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export function generateInventory({seed, count, prefix = 'item'}: {
  seed: number | string;
  count?: number;
  prefix?: string;
}): RowV1[] {
  if (typeof prefix !== 'string' || !PREFIX_PATTERN.test(prefix)) {
    throw new Error('Invalid prefix');
  }
  const random = createRandom(seed);
  // When count is omitted the dataset size itself depends on the seed.
  const size = count === undefined ? 12 + Math.floor(random() * 37) : count;
  if (!Number.isSafeInteger(size) || size < 0 || size > MAX_ITEMS) {
    throw new Error('Invalid count');
  }
  const usedIds = new Set<string>();
  const rows: RowV1[] = [];
  for (let index = 0; index < size; index++) {
    let id = '';
    do {
      id = `${prefix}-${Math.floor(random() * 0x1000000).toString(16).padStart(6, '0')}`;
    } while (usedIds.has(id));
    usedIds.add(id);
    // The first three rows cover every category so small datasets still have a non-empty filter result.
    const category = index < CATEGORIES.length
      ? CATEGORIES[index]
      : CATEGORIES[Math.floor(random() * CATEGORIES.length)];
    rows.push({id, category, value: Math.floor(random() * 100)});
  }
  for (let i = rows.length - 1; i > 0; i--) {
    const j = Math.floor(random() * (i + 1));
    [rows[i], rows[j]] = [rows[j], rows[i]];
  }
  return rows;
}

// ---------------------------------------------------------------------------
// Published contracts and digests
// ---------------------------------------------------------------------------

const SNAPSHOT_NOTE = 'Each service instance serves an immutable snapshot of its dataset taken at creation. '
  + 'A complete walk over the pagination returns every row exactly once, in a stable order. '
  + 'Changing the dataset requires a new service instance; pagination state from an old instance must not be reused.';

function contractV1(): Record<string, Json> {
  return {
    contract: 'demo-inventory-api',
    version: 'v1',
    synthetic: true,
    read_write_class: 'read-only',
    pagination: {
      style: 'cursor',
      request_parameter: 'cursor',
      first_page: 'omit the cursor or send null',
      response_field: 'next_cursor',
      end_of_data: 'next_cursor is null',
    },
    snapshot_consistency: SNAPSHOT_NOTE,
    row: {id: 'string, unique', category: 'string', value: 'integer'},
    operations: [
      {
        id: 'inventory.list',
        access: 'read-only',
        parameters: {cursor: {type: ['string', 'null'], required: false, description: 'opaque cursor from a previous response'}},
        response: {data: 'array of rows', next_cursor: 'string or null', version: 'v1'},
      },
      {
        id: 'inventory.filter',
        access: 'read-only',
        parameters: {
          rows: {type: 'array of rows', required: true, max_items: MAX_ITEMS},
          category: {type: 'string', required: true},
        },
        response: {type: 'array of rows whose category equals the requested category'},
      },
    ],
    http: {
      items: 'GET /inventory/v1/items?cursor=<cursor>',
      contract: 'GET /inventory/v1/contract',
    },
  };
}

function contractV2(): Record<string, Json> {
  return {
    contract: 'demo-inventory-api',
    version: 'v2',
    synthetic: true,
    read_write_class: 'read-only',
    pagination: {
      style: 'page-number',
      request_parameter: 'page',
      first_page: 'page 1 (pages are 1-based)',
      response_fields: ['page', 'total_pages', 'next_page'],
      end_of_data: 'next_page is null',
    },
    snapshot_consistency: SNAPSHOT_NOTE,
    row: {id: 'string, unique', kind: 'string', amount: 'integer'},
    operations: [
      {
        id: 'inventory.page',
        access: 'read-only',
        parameters: {page: {type: 'integer', required: true, minimum: 1, description: '1-based page number'}},
        response: {items: 'array of rows', page: 'integer', total_pages: 'integer', next_page: 'integer or null', version: 'v2'},
      },
      {
        id: 'inventory.filter_kind',
        access: 'read-only',
        parameters: {
          rows: {type: 'array of rows', required: true, max_items: MAX_ITEMS},
          kind: {type: 'string', required: true},
        },
        response: {type: 'array of rows whose kind equals the requested kind'},
      },
    ],
    http: {
      items: 'GET /inventory/v2/items?page=<page>',
      contract: 'GET /inventory/v2/contract',
    },
  };
}

function assertVersion(version: unknown): asserts version is ContractVersion {
  if (version !== 'v1' && version !== 'v2') {
    throw new Error('Unknown contract version');
  }
}

export function contractDocument(version: ContractVersion): Record<string, Json> {
  assertVersion(version);
  return version === 'v1' ? contractV1() : contractV2();
}

// Sorted-key JSON so the digest does not depend on property insertion order.
export function canonicalJson(value: Json): string {
  if (Array.isArray(value)) {
    return `[${value.map(canonicalJson).join(',')}]`;
  }
  if (value !== null && typeof value === 'object') {
    const keys = Object.keys(value).sort();
    return `{${keys.map((key) => `${JSON.stringify(key)}:${canonicalJson(value[key])}`).join(',')}}`;
  }
  return JSON.stringify(value);
}

const sha256Hex = (text: string): string => createHash('sha256').update(text).digest('hex');

export function contractDigest(version: ContractVersion): string {
  return sha256Hex(canonicalJson(contractDocument(version)));
}

export function environmentFor(version: ContractVersion): EnvironmentFingerprint {
  const document = contractDocument(version);
  const operations = (document.operations as Array<Record<string, Json>>).map((op) => ({id: op.id, access: op.access}));
  const capability = {domain: 'inventory', version, pagination: (document.pagination as Record<string, Json>).style, operations};
  return {
    domain: 'inventory',
    contract_version: version,
    contract_digest: contractDigest(version),
    runner_fingerprint: 'bounded-dsl-v1',
    capability_fingerprint: sha256Hex(canonicalJson(capability)),
    read_write_class: 'read-only',
  };
}

// ---------------------------------------------------------------------------
// In-process services
// ---------------------------------------------------------------------------

function validateItems(items: unknown): RowV1[] {
  if (!Array.isArray(items) || items.length > MAX_ITEMS) {
    throw new Error('Invalid items');
  }
  const seen = new Set<string>();
  return items.map((item) => {
    if (!isPlainObject(item)
      || typeof item.id !== 'string' || !ID_PATTERN.test(item.id)
      || typeof item.category !== 'string' || item.category.length === 0 || item.category.length > 32
      || typeof item.value !== 'number' || !Number.isSafeInteger(item.value)
      || seen.has(item.id)) {
      throw new Error('Invalid items');
    }
    seen.add(item.id);
    return {id: item.id, category: item.category, value: item.value};
  });
}

function validatePageSize(pageSize: unknown): number {
  if (!Number.isSafeInteger(pageSize) || (pageSize as number) < 1 || (pageSize as number) > MAX_PAGE_SIZE) {
    throw new Error('Invalid page size');
  }
  return pageSize as number;
}

const encodeCursor = (offset: number): string => Buffer.from(String(offset)).toString('base64url');

// Only cursors this service could have produced are accepted: canonical base64url of a decimal offset.
function decodeCursor(cursor: unknown, total: number): number {
  if (cursor === null || cursor === undefined) {
    return 0;
  }
  if (typeof cursor !== 'string' || cursor.length === 0 || cursor.length > 16) {
    throw new InvalidParameterError('Invalid cursor');
  }
  const text = Buffer.from(cursor, 'base64url').toString();
  if (!/^(0|[1-9][0-9]{0,8})$/.test(text) || encodeCursor(Number(text)) !== cursor) {
    throw new InvalidParameterError('Invalid cursor');
  }
  const offset = Number(text);
  if (offset > total) {
    throw new InvalidParameterError('Invalid cursor');
  }
  return offset;
}

export function createInventoryService(options: {version: 'v1'; items: RowV1[]; pageSize: number}): InventoryServiceV1;
export function createInventoryService(options: {version: 'v2'; items: RowV1[]; pageSize: number}): InventoryServiceV2;
export function createInventoryService(options: {version: ContractVersion; items: RowV1[]; pageSize: number}): InventoryService;
export function createInventoryService({version, items, pageSize}: {
  version: ContractVersion;
  items: RowV1[];
  pageSize: number;
}): InventoryService {
  assertVersion(version);
  const rows = validateItems(items);
  const size = validatePageSize(pageSize);
  if (version === 'v1') {
    return {
      version: 'v1',
      async list(params = {}) {
        const {cursor = null, limit = size} = strictParams(params, ['cursor', 'limit']) as {cursor?: unknown; limit?: unknown};
        if (!Number.isSafeInteger(limit) || (limit as number) < 1 || (limit as number) > MAX_PAGE_SIZE) {
          throw new InvalidParameterError('Invalid limit');
        }
        const offset = decodeCursor(cursor, rows.length);
        const data = rows.slice(offset, offset + (limit as number)).map((row) => ({...row}));
        const next = offset + data.length;
        return {data, next_cursor: next < rows.length ? encodeCursor(next) : null, version: 'v1'};
      },
    };
  }
  const totalPages = Math.max(1, Math.ceil(rows.length / size));
  return {
    version: 'v2',
    async page(params) {
      const {page} = strictParams(params, ['page']);
      if (!Number.isSafeInteger(page) || (page as number) < 1 || (page as number) > totalPages) {
        throw new InvalidParameterError('Invalid page');
      }
      const number = page as number;
      const start = (number - 1) * size;
      const slice = rows.slice(start, start + size).map((row) => ({id: row.id, kind: row.category, amount: row.value}));
      return {items: slice, page: number, total_pages: totalPages, next_page: number < totalPages ? number + 1 : null, version: 'v2'};
    },
  };
}

// ---------------------------------------------------------------------------
// Connector registries (read-only operations only)
// ---------------------------------------------------------------------------

function checkRows<T extends Record<string, unknown>>(rows: unknown, fields: readonly [string, string, string]): T[] {
  const [idField, labelField, numberField] = fields;
  if (!Array.isArray(rows) || rows.length > MAX_ITEMS) {
    throw new InvalidParameterError('Invalid rows');
  }
  for (const row of rows) {
    if (!isPlainObject(row)
      || typeof row[idField] !== 'string'
      || typeof row[labelField] !== 'string'
      || typeof row[numberField] !== 'number') {
      throw new InvalidParameterError('Invalid rows');
    }
  }
  return rows as T[];
}

export function registryFor(service: InventoryService): Registry {
  if (service?.version === 'v1' && typeof service.list === 'function') {
    const v1 = service;
    return {
      'inventory.list': async (params) => {
        const {cursor} = strictParams(params, ['cursor']);
        if (cursor !== undefined && cursor !== null && typeof cursor !== 'string') {
          throw new InvalidParameterError('Invalid cursor');
        }
        return await v1.list({cursor: cursor as string | null | undefined}) as unknown as Json;
      },
      'inventory.filter': (params) => {
        const {rows, category} = strictParams(params, ['rows', 'category']);
        if (typeof category !== 'string') {
          throw new InvalidParameterError('Invalid category');
        }
        return checkRows<RowV1>(rows, ['id', 'category', 'value']).filter((row) => row.category === category) as unknown as Json;
      },
    };
  }
  if (service?.version === 'v2' && typeof service.page === 'function') {
    const v2 = service;
    return {
      'inventory.page': async (params) => {
        const {page} = strictParams(params, ['page']);
        if (typeof page !== 'number') {
          throw new InvalidParameterError('Invalid page');
        }
        return await v2.page({page}) as unknown as Json;
      },
      'inventory.filter_kind': (params) => {
        const {rows, kind} = strictParams(params, ['rows', 'kind']);
        if (typeof kind !== 'string') {
          throw new InvalidParameterError('Invalid kind');
        }
        return checkRows<RowV2>(rows, ['id', 'kind', 'amount']).filter((row) => row.kind === kind) as unknown as Json;
      },
    };
  }
  throw new Error('Unknown inventory service');
}

// Reference v2 procedure. Pagination fits the existing DSL because the response carries next_page.
export function inventoryProcedureV2(maxPages = 50): Procedure {
  return {
    steps: [
      {op: 'set', name: 'page', value: {literal: 1}},
      {op: 'set', name: 'rows', value: {literal: []}},
      {
        op: 'repeat_until',
        max_iterations: maxPages,
        steps: [
          {op: 'call', operation_id: 'inventory.page', params: {object: {page: {ref: ['state', 'page']}}}, save_as: 'page'},
          {op: 'assert', test: {eq: [{ref: ['results', 'page', 'version']}, {literal: 'v2'}]}, message: 'Unexpected contract version'},
          {op: 'append', name: 'rows', value: {ref: ['results', 'page', 'items']}},
          {op: 'set', name: 'page', value: {ref: ['results', 'page', 'next_page']}},
        ],
        until: {eq: [{ref: ['state', 'page']}, {literal: null}]},
      },
      {
        op: 'call',
        operation_id: 'inventory.filter_kind',
        params: {object: {rows: {ref: ['state', 'rows']}, kind: {ref: ['input', 'kind']}}},
        save_as: 'selected',
      },
      {op: 'return', value: {ref: ['results', 'selected']}},
    ],
  };
}

// ---------------------------------------------------------------------------
// Oracle: independent of the service and registry code paths
// ---------------------------------------------------------------------------

const byId = <T extends {id: string}>(a: T, b: T): number => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0);

export function expectedRecords(items: ReadonlyArray<{id: string; category: string; value?: number}>, category: string): RowV1[] {
  return items
    .filter((item) => item.category === category)
    .map((item) => ({id: item.id, category: item.category, value: item.value as number}))
    .sort(byId);
}

export function expectedRecordsV2(items: ReadonlyArray<{id: string; category: string; value?: number}>, kind: string): RowV2[] {
  return items
    .filter((item) => item.category === kind)
    .map((item) => ({id: item.id, kind: item.category, amount: item.value as number}))
    .sort(byId);
}

// Same contract as verifyInventoryResult, for the v2 row shape: result is {kind, records}.
export function verifyV2Result({result, sourceItems, kind}: {result: unknown; sourceItems: unknown; kind: string}) {
  if (!isPlainObject(result) || !Array.isArray(result.records) || !Array.isArray(sourceItems)) {
    return {passed: false, reason: 'invalid-input'};
  }
  const records: unknown[] = result.records;
  const wellFormed = records.every((record) => isPlainObject(record)
    && Object.keys(record).length === 3
    && typeof record.id === 'string'
    && typeof record.kind === 'string'
    && typeof record.amount === 'number');
  if (!wellFormed) {
    return {passed: false, reason: 'invalid-records'};
  }
  const actual = (records as RowV2[]).slice().sort(byId);
  const expected = expectedRecordsV2(sourceItems as RowV1[], kind);
  const passed = new Set(actual.map((row) => row.id)).size === actual.length
    && JSON.stringify(actual) === JSON.stringify(expected)
    && result.kind === kind;
  return {passed, expectedCount: expected.length, actualCount: actual.length, reason: passed ? null : 'incomplete-or-incorrect'};
}

// ---------------------------------------------------------------------------
// Optional read-only HTTP binding (node:http)
// ---------------------------------------------------------------------------

export function createInventoryHttpHandler(services: {v1?: InventoryServiceV1; v2?: InventoryServiceV2}) {
  const bound: Record<string, InventoryService | undefined> = {};
  for (const version of CONTRACT_VERSIONS) {
    const service = services?.[version];
    if (service !== undefined) {
      if (service.version !== version) {
        throw new Error('Service version mismatch');
      }
      bound[version] = service;
    }
  }

  function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
    const payload = JSON.stringify(body);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(payload),
      'cache-control': 'no-store',
      'x-content-type-options': 'nosniff',
      ...extra,
    });
    res.end(payload);
  }

  // Returns the single value of an allowed query parameter, rejecting unknown names, repeats and empty values.
  function queryValue(url: URL, name: string): string | undefined {
    for (const key of new Set(url.searchParams.keys())) {
      if (key !== name) {
        throw new InvalidParameterError(`Unknown parameter`);
      }
    }
    const values = url.searchParams.getAll(name);
    if (values.length > 1 || values[0] === '') {
      throw new InvalidParameterError(`Invalid ${name}`);
    }
    return values[0];
  }

  return async function handle(req: IncomingMessage, res: ServerResponse): Promise<void> {
    try {
      if (req.method !== 'GET') {
        send(res, 405, {error: 'method_not_allowed', message: 'Only GET is supported'}, {allow: 'GET'});
        return;
      }
      let url: URL;
      try {
        url = new URL(req.url ?? '/', 'http://localhost');
      } catch {
        send(res, 400, {error: 'invalid_request', message: 'Invalid URL'});
        return;
      }
      const match = /^\/inventory\/(v[0-9]{1,3})\/(items|contract)$/.exec(url.pathname);
      const version = match?.[1];
      if (!match || (version !== 'v1' && version !== 'v2') || !bound[version]) {
        send(res, 404, {error: 'not_found', message: 'Unknown route'});
        return;
      }
      const service = bound[version];
      if (match[2] === 'contract') {
        if (url.searchParams.size > 0) {
          throw new InvalidParameterError('Unknown parameter');
        }
        send(res, 200, {contract: contractDocument(version), digest: contractDigest(version)});
        return;
      }
      if (service.version === 'v1') {
        const cursor = queryValue(url, 'cursor');
        send(res, 200, await service.list({cursor: cursor ?? null}));
        return;
      }
      const raw = queryValue(url, 'page');
      if (raw !== undefined && !/^[1-9][0-9]{0,5}$/.test(raw)) {
        throw new InvalidParameterError('Invalid page');
      }
      send(res, 200, await service.page({page: raw === undefined ? 1 : Number(raw)}));
    } catch (error) {
      if (error instanceof InvalidParameterError) {
        send(res, 400, {error: 'invalid_parameter', message: error.message});
        return;
      }
      send(res, 500, {error: 'internal_error', message: 'Internal error'});
    }
  };
}
