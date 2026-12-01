// Read-only probe of the documented Telegraph discovery endpoints.
//
// Guarantees enforced in code, not by convention:
//   * only GET requests are ever built (the HTTP method is not a parameter),
//   * only allowlisted https hosts and path patterns are contacted,
//   * redirects are refused instead of followed,
//   * an API key, if supplied, is attached only to the backend host and is
//     never printed or written,
//   * snapshots keep a fixed set of public fields plus the sha256 of the raw body.
//
// Usage:
//   node scripts/telegraph-probe.mts OUT_DIR [--intent NAME]... [--signal HASH] [--authenticated]
//
// --authenticated reads TELEGRAPH_API_KEY and performs GET /agent/spend and
// GET /engine/escrow/balance. Only the JSON shape (key names and types) of
// those answers is recorded, never values.
import {createHash} from 'node:crypto';
import {mkdir, writeFile} from 'node:fs/promises';
import {join, resolve} from 'node:path';
import {pathToFileURL} from 'node:url';

export const NODE_HOST = 'devnode.telegraphprotocol.com';
export const BACKEND_HOST = 'backend.telegraphprotocol.com';
export const ALLOWED_HOSTS: readonly string[] = Object.freeze([NODE_HOST, BACKEND_HOST]);

export const DEFAULT_INTENTS: readonly string[] = Object.freeze([
  'QUESTION_ANSWERING',
  'QUESTION_ANSWERING_GENERAL',
  'CHAT_COMPLETION_GENERAL',
  'TASK_COMPLETION_GENERAL',
  'RESEARCH_QUERY_GENERAL',
  'TELEGRAPH_KNOWLEDGE_GENERAL',
  'CRYPTO_PRICE_USD',
]);

const MAX_BODY_BYTES = 8 * 1024 * 1024;
const NAME = '[A-Z0-9_]{1,80}';

interface EndpointRule {
  host: string;
  path: RegExp;
  search: RegExp;
  auth: 'none' | 'key';
}

// Every URL the probe may contact. Nothing under /agent/chat or any ask route is listed.
const RULES: readonly EndpointRule[] = Object.freeze([
  {host: NODE_HOST, path: /^\/engine\/v1\/intents$/, search: /^$/, auth: 'none'},
  {host: NODE_HOST, path: new RegExp(`^/engine/v1/intents/${NAME}$`), search: /^$/, auth: 'none'},
  {host: NODE_HOST, path: /^\/api\/miners$/, search: new RegExp(`^(\\?intent=${NAME}&limit=[0-9]{1,3})?$`), auth: 'none'},
  {host: NODE_HOST, path: /^\/engine\/v1\/signal\/(0x)?[0-9a-fA-F]{8,128}$/, search: /^$/, auth: 'none'},
  {host: BACKEND_HOST, path: /^\/agent\/spend$/, search: /^(\?limit=[0-9]{1,3})?$/, auth: 'key'},
  {host: BACKEND_HOST, path: /^\/engine\/escrow\/balance$/, search: /^$/, auth: 'key'},
]);

export type FetchLike = (url: string, init: RequestInit) => Promise<Response>;

/** Validates a URL against the host and path allowlist and returns its rule. */
export function assertReadOnlyUrl(raw: string): EndpointRule {
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    throw new Error('invalid url');
  }
  if (url.protocol !== 'https:') throw new Error('https required');
  if (url.username || url.password || url.port || url.hash) throw new Error('url must not carry credentials, port or fragment');
  if (!ALLOWED_HOSTS.includes(url.hostname)) throw new Error('host not allowed');
  const rule = RULES.find((item) => item.host === url.hostname && item.path.test(url.pathname) && item.search.test(url.search));
  if (!rule) throw new Error('path not allowed');
  return rule;
}

export interface ProbeResponse {
  url: string;
  status: number;
  contentType: string | null;
  dateHeader: string | null;
  bytes: number;
  sha256: string;
  json: unknown;
}

/** Performs one GET. The method, redirect mode and headers are fixed here. */
export async function probeGet(options: {
  url: string;
  fetchImpl?: FetchLike;
  timeoutMs?: number;
  apiKey?: string;
}): Promise<ProbeResponse> {
  const {url, fetchImpl = fetch, timeoutMs = 15000, apiKey} = options;
  const rule = assertReadOnlyUrl(url);
  const headers: Record<string, string> = {accept: 'application/json'};
  // The key goes only to rules that expect one; other hosts never see it.
  if (rule.auth === 'key' && apiKey) headers.authorization = `Bearer ${apiKey}`;
  let response: Response;
  try {
    response = await fetchImpl(url, {
      method: 'GET',
      redirect: 'manual',
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (error) {
    const cause = error instanceof Error ? (error as Error & {cause?: {code?: string}}).cause : undefined;
    const code = cause?.code ?? (error instanceof Error ? error.name : 'unknown');
    throw new Error(`request failed: ${code}`);
  }
  if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
    throw new Error('redirect refused');
  }
  const text = await response.text();
  const bytes = Buffer.byteLength(text);
  if (bytes > MAX_BODY_BYTES) throw new Error('response too large');
  let json: unknown = null;
  try {
    json = JSON.parse(text);
  } catch {
    json = null;
  }
  return {
    url,
    status: response.status,
    contentType: response.headers.get('content-type'),
    dateHeader: response.headers.get('date'),
    bytes,
    sha256: createHash('sha256').update(text).digest('hex'),
    json,
  };
}

type Json = null | boolean | number | string | Json[] | {[key: string]: Json};

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function str(value: unknown): string | null {
  return typeof value === 'string' ? value : null;
}

function num(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

/** Reduces the intent list to the fields the adapter and the report depend on. */
export function sanitizeIntentList(body: unknown): Json {
  if (!isRecord(body) || !Array.isArray(body.intents)) throw new Error('unrecognized intent list');
  return {
    count: num(body.count),
    canonical_on_chain: num(body.canonical_on_chain),
    with_miners: num(body.with_miners),
    intents: body.intents.filter(isRecord).map((item) => ({
      intent_name: str(item.intent_name),
      miner_count: num(item.miner_count),
      canonical: item.canonical === true,
      lifecycle_state: str(item.lifecycle_state),
      class: str(item.class),
      family: str(item.family),
    })),
  };
}

/** Keeps the request/response schema and miner identifiers, drops third-party text, URLs and addresses. */
export function sanitizeIntentDetail(body: unknown): Json {
  if (!isRecord(body)) throw new Error('unrecognized intent detail');
  const lifecycle = isRecord(body.lifecycle) ? body.lifecycle : {};
  const onchain = isRecord(body.onchain) ? body.onchain : {};
  const miners = Array.isArray(body.miners) ? body.miners : [];
  return {
    intent_name: str(body.intent_name),
    intent_id: str(body.intent_id),
    class: str(body.class),
    family: str(body.family),
    prefix: body.prefix === true,
    children: Array.isArray(body.children) ? body.children.filter((x): x is string => typeof x === 'string') : [],
    version: num(body.version),
    miner_count: num(body.miner_count),
    lifecycle_state: str(lifecycle.state),
    lifecycle_reasons: Array.isArray(lifecycle.reasons) ? lifecycle.reasons.filter((x): x is string => typeof x === 'string') : [],
    request: (body.request ?? null) as Json,
    response: (body.response ?? null) as Json,
    onchain_ready: onchain.ready === true,
    onchain_reason: str(onchain.reason),
    miners: miners.filter(isRecord).map((miner) => ({
      id: str(miner.id),
      slug: str(miner.slug),
      compatible: miner.compatible === true,
      mapping: str(miner.mapping),
    })),
  };
}

/** Keeps only identifiers and the price from the miner catalogue. */
export function sanitizeMinerList(body: unknown): Json {
  if (!Array.isArray(body)) throw new Error('unrecognized miner list');
  return body.filter(isRecord).map((miner) => ({
    id: typeof miner.id === 'string' || typeof miner.id === 'number' ? String(miner.id) : null,
    slug: str(miner.slug),
    protocol: str(miner.protocol),
    activation_status: str(miner.activation_status),
    min_price_usdc: typeof miner.min_price_usdc === 'string' || typeof miner.min_price_usdc === 'number' ? String(miner.min_price_usdc) : null,
  }));
}

/** Describes the structure of a value (key names and types) without keeping any value. */
export function shapeOf(value: unknown, depth = 0): Json {
  if (value === null) return 'null';
  if (Array.isArray(value)) return depth >= 4 || value.length === 0 ? [] : [shapeOf(value[0], depth + 1)];
  if (isRecord(value)) {
    if (depth >= 4) return 'object';
    const out: {[key: string]: Json} = {};
    for (const key of Object.keys(value).sort().slice(0, 60)) out[key] = shapeOf(value[key], depth + 1);
    return out;
  }
  return typeof value;
}

/** Error bodies are kept only when they are the short documented {message, statusCode} form. */
export function sanitizeErrorBody(body: unknown): Json {
  if (!isRecord(body)) return null;
  const message = str(body.message);
  return {
    message: message === null ? null : message.slice(0, 200),
    statusCode: num(body.statusCode),
  };
}

const SECRET_PATTERNS: readonly RegExp[] = [
  /\banjoman_[A-Za-z0-9_-]{8,}/,
  /\btgk_[A-Za-z0-9_-]{8,}/,
  /Bearer\s+\S+/i,
  /0x[0-9a-fA-F]{64}\b/,
];

/** Throws if serialized output looks like it carries a key or a private-key-sized hex value. */
export function assertNoSecrets(serialized: string): void {
  for (const pattern of SECRET_PATTERNS) {
    if (pattern.test(serialized)) throw new Error('snapshot rejected: possible secret');
  }
}

export interface SnapshotFile {
  url: string;
  retrieved_at: string;
  http_status: number;
  raw_sha256: string;
  raw_bytes: number;
  body: Json;
}

export interface ManifestEntry {
  name: string;
  url: string;
  ok: boolean;
  http_status: number | null;
  error: string | null;
  content_type: string | null;
  server_date: string | null;
  raw_sha256: string | null;
  raw_bytes: number | null;
  snapshot_file: string | null;
}

export interface ProbeResult {
  manifest: {
    tool: string;
    started_at: string;
    finished_at: string;
    authenticated: boolean;
    entries: ManifestEntry[];
  };
  files: Map<string, string>;
}

interface Target {
  name: string;
  file: string;
  url: string;
  mode: 'intent-list' | 'intent-detail' | 'miners' | 'shape' | 'error-body';
}

export function buildTargets(options: {intents: readonly string[]; signalHash?: string; authenticated: boolean}): Target[] {
  const base = `https://${NODE_HOST}`;
  const targets: Target[] = [{name: 'intent list', file: 'intents.json', url: `${base}/engine/v1/intents`, mode: 'intent-list'}];
  for (const intent of options.intents) {
    targets.push({name: `intent ${intent}`, file: `intent-${intent}.json`, url: `${base}/engine/v1/intents/${intent}`, mode: 'intent-detail'});
  }
  for (const intent of options.intents.filter((item) => item.endsWith('_GENERAL') || item === 'CRYPTO_PRICE_USD')) {
    targets.push({name: `miners ${intent}`, file: `miners-${intent}.json`, url: `${base}/api/miners?intent=${intent}&limit=50`, mode: 'miners'});
  }
  if (options.signalHash) {
    targets.push({name: 'signal lookup', file: 'signal-shape.json', url: `${base}/engine/v1/signal/${options.signalHash}`, mode: 'shape'});
  }
  // Without a key the backend answers 401: this only shows the host is reachable.
  targets.push({name: 'backend spend (anonymous or keyed)', file: options.authenticated ? 'backend-spend-shape.json' : 'backend-spend-anonymous.json', url: `https://${BACKEND_HOST}/agent/spend?limit=1`, mode: options.authenticated ? 'shape' : 'error-body'});
  if (options.authenticated) {
    targets.push({name: 'backend escrow balance', file: 'backend-escrow-balance-shape.json', url: `https://${BACKEND_HOST}/engine/escrow/balance`, mode: 'shape'});
  }
  return targets;
}

function sanitizeBody(mode: Target['mode'], response: ProbeResponse): Json {
  if (response.status < 200 || response.status >= 300) return sanitizeErrorBody(response.json);
  switch (mode) {
    case 'intent-list':
      return sanitizeIntentList(response.json);
    case 'intent-detail':
      return sanitizeIntentDetail(response.json);
    case 'miners':
      return sanitizeMinerList(response.json);
    case 'shape':
      return shapeOf(response.json);
    case 'error-body':
      return sanitizeErrorBody(response.json);
  }
}

/** Runs every target sequentially and returns the files to write. Performs no disk or console output. */
export async function runProbe(options: {
  fetchImpl?: FetchLike;
  intents?: readonly string[];
  signalHash?: string;
  apiKey?: string;
  now?: () => Date;
  timeoutMs?: number;
  pauseMs?: number;
}): Promise<ProbeResult> {
  const now = options.now ?? (() => new Date());
  const authenticated = Boolean(options.apiKey);
  const targets = buildTargets({intents: options.intents ?? DEFAULT_INTENTS, signalHash: options.signalHash, authenticated});
  const startedAt = now().toISOString();
  const files = new Map<string, string>();
  const entries: ManifestEntry[] = [];
  for (const target of targets) {
    const entry: ManifestEntry = {
      name: target.name,
      url: target.url,
      ok: false,
      http_status: null,
      error: null,
      content_type: null,
      server_date: null,
      raw_sha256: null,
      raw_bytes: null,
      snapshot_file: null,
    };
    try {
      const response = await probeGet({url: target.url, fetchImpl: options.fetchImpl, timeoutMs: options.timeoutMs, apiKey: options.apiKey});
      entry.http_status = response.status;
      entry.content_type = response.contentType;
      entry.server_date = response.dateHeader;
      entry.raw_sha256 = response.sha256;
      entry.raw_bytes = response.bytes;
      entry.ok = response.status >= 200 && response.status < 300;
      const snapshot: SnapshotFile = {
        url: response.url,
        retrieved_at: now().toISOString(),
        http_status: response.status,
        raw_sha256: response.sha256,
        raw_bytes: response.bytes,
        body: sanitizeBody(target.mode, response),
      };
      const serialized = JSON.stringify(snapshot, null, 2) + '\n';
      assertNoSecrets(serialized);
      files.set(target.file, serialized);
      entry.snapshot_file = target.file;
    } catch (error) {
      entry.error = error instanceof Error ? error.message : 'unknown error';
    }
    entries.push(entry);
    if (options.pauseMs) await new Promise((done) => setTimeout(done, options.pauseMs));
  }
  const manifest = {
    tool: 'scripts/telegraph-probe.mts',
    started_at: startedAt,
    finished_at: now().toISOString(),
    authenticated,
    entries,
  };
  files.set('manifest.json', JSON.stringify(manifest, null, 2) + '\n');
  return {manifest, files};
}

/** One-screen summary, derived only from sanitized snapshots. */
export function summarize(result: ProbeResult): string[] {
  const lines: string[] = [];
  for (const entry of result.manifest.entries) {
    const status = entry.error ? `ERROR ${entry.error}` : `HTTP ${entry.http_status}`;
    lines.push(`${status}  ${entry.name}  ${entry.url}`);
  }
  const listFile = result.files.get('intents.json');
  if (listFile) {
    const body = (JSON.parse(listFile) as SnapshotFile).body as {intents?: Array<{intent_name: string; miner_count: number; canonical: boolean; lifecycle_state: string}>};
    const items = body.intents ?? [];
    const usable = items.filter((item) => item.canonical && item.miner_count > 0);
    lines.push(`intents listed: ${items.length}; canonical with miners: ${usable.length}`);
  }
  return lines;
}

function parseArgs(argv: string[]) {
  const intents: string[] = [];
  let outDir: string | undefined;
  let signalHash: string | undefined;
  let authenticated = false;
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--intent') {
      index += 1;
      if (!/^[A-Z0-9_]{1,80}$/.test(argv[index] ?? '')) throw new Error('--intent needs an upper-case intent name');
      intents.push(argv[index]);
    } else if (arg === '--signal') {
      index += 1;
      if (!/^(0x)?[0-9a-fA-F]{8,128}$/.test(argv[index] ?? '')) throw new Error('--signal needs a hex hash');
      signalHash = argv[index];
    } else if (arg === '--authenticated') {
      authenticated = true;
    } else if (arg.startsWith('--')) {
      throw new Error(`unknown option ${arg}`);
    } else if (!outDir) {
      outDir = arg;
    } else {
      throw new Error('only one output directory is accepted');
    }
  }
  if (!outDir) throw new Error('Usage: node scripts/telegraph-probe.mts OUT_DIR [--intent NAME]... [--signal HASH] [--authenticated]');
  return {outDir: resolve(outDir), intents: intents.length ? intents : [...DEFAULT_INTENTS], signalHash, authenticated};
}

async function main() {
  const args = parseArgs(process.argv.slice(2));
  const apiKey = args.authenticated ? process.env.TELEGRAPH_API_KEY : undefined;
  if (args.authenticated && !apiKey) throw new Error('--authenticated needs TELEGRAPH_API_KEY in the environment');
  const result = await runProbe({intents: args.intents, signalHash: args.signalHash, apiKey, pauseMs: 250});
  await mkdir(args.outDir, {recursive: true});
  for (const [file, content] of result.files) await writeFile(join(args.outDir, file), content);
  for (const line of summarize(result)) console.log(line);
  console.log(`snapshots written to ${args.outDir}`);
  if (result.manifest.entries.every((entry) => !entry.ok && entry.http_status === null)) process.exitCode = 1;
}

if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  main().catch((error: unknown) => {
    console.error(error instanceof Error ? error.message : 'probe failed');
    process.exitCode = 1;
  });
}
