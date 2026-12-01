import { createHash } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { assertProcedure } from './runtime.mts';
import { capsuleDigest, type Capsule, type Attestation, type EvidenceMode } from './memory.mts';
import { assertPublicSafe } from './release.mts';

// CollectiveProvider: sells verification of a released PUBLIC procedure.
// It never executes anything from a request, never reads private memory and
// only serves capsules that the injected catalog returns and the injected
// verifier vouches for.

export const PROVIDER_NAME = 'collective-procedure-verification';
export const PROVIDER_VERSION = '1.0.0';
export const QUERY_PATH = '/provider/query';
export const HEALTH_PATH = '/provider/health';
export const CAPABILITIES_PATH = '/provider/capabilities';

export interface ContractQuery {
  domain: string;
  contract_version: string;
  contract_digest: string;
}
export interface ContractRef {
  contract_version: string;
  contract_digest: string;
}
export interface ProviderCatalog {
  // Exact match on all three fields, or null. Never a "closest" capsule.
  find(query: ContractQuery): Capsule | null | Promise<Capsule | null>;
  // Contracts that have a released capsule in this domain. Used only to tell
  // "incompatible contract" apart from "nothing known about this domain".
  contracts(domain: string): readonly ContractRef[] | Promise<readonly ContractRef[]>;
}
export interface AttestationSummary {
  capsule_digest: string;
  cases_passed: number;
  cases_total: number;
  evidence_mode: EvidenceMode;
  checker_id: string;
}
export interface VerificationOutcome {
  passed: boolean;
  summary: AttestationSummary;
  // Signed attestation, when the verifier has one, so the buyer can check it with the checker public key.
  attestation?: Attestation;
}
export type ProviderVerify = (capsule: Capsule) => VerificationOutcome | Promise<VerificationOutcome>;
export interface ProviderLimits {
  maxBodyBytes?: number;
  rateLimit?: { windowMs: number; max: number };
  maxIdempotencyEntries?: number;
}
export interface ProviderIdentity {
  id: string;
  operator: string;
  operator_relation?: 'same_operator' | 'independent';
  data_kind?: 'synthetic' | 'live';
}
export interface ProviderHandlerOptions {
  catalog: ProviderCatalog;
  verify: ProviderVerify;
  limits?: ProviderLimits;
  provider?: ProviderIdentity;
  rateLimitKey?: (req: IncomingMessage) => string;
  now?: () => number;
}
export type ProviderStatus = 'matched' | 'no_match' | 'incompatible';
export interface ProviderResponse {
  request_id: string;
  status: ProviderStatus;
  capsule?: Capsule;
  attestation_summary?: AttestationSummary;
  attestation?: Attestation;
  reason?: string;
  provider: { id: string; operator: string };
  served_at: string;
  response_digest: string;
}
export interface ParsedProviderResponse extends Omit<ProviderResponse, 'capsule'> {
  // The capsule is untrusted data: signature, attestation, applicability and
  // lifecycle must still be checked locally before anything runs.
  capsule?: Capsule;
  trusted: false;
}

const DEFAULT_LIMITS = { maxBodyBytes: 8192, rateLimit: { windowMs: 60_000, max: 30 }, maxIdempotencyEntries: 1000 };
const REQUEST_ID = /^[A-Za-z0-9._:-]{8,128}$/;
const CONTRACT_VERSION = /^[A-Za-z0-9._-]{1,64}$/;
const CONTRACT_DIGEST = /^[A-Za-z0-9._:-]{1,128}$/;
const DOMAIN = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const MAX_RESPONSE_BYTES = 512 * 1024;
const REQUEST_FIELDS = ['request_id', 'contract_version', 'contract_digest', 'task'];
const TASK_FIELDS = ['domain', 'goal'];
const RESPONSE_FIELDS = new Set(['request_id', 'status', 'capsule', 'attestation_summary', 'attestation', 'reason', 'provider', 'served_at', 'response_digest']);

export function canonicalJson(value: unknown): string {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return JSON.stringify(value);
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) throw new TypeError('payload must be finite JSON data');
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (typeof value === 'object' && value !== undefined) {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record)
      .filter(key => record[key] !== undefined)
      .sort()
      .map(key => `${JSON.stringify(key)}:${canonicalJson(record[key])}`)
      .join(',')}}`;
  }
  throw new TypeError('payload must be JSON data');
}

const sha256 = (text: string): string => createHash('sha256').update(text).digest('hex');
const isRecord = (value: unknown): value is Record<string, unknown> => value !== null && typeof value === 'object' && !Array.isArray(value);

export function responseDigest(response: Omit<ProviderResponse, 'response_digest'> | ProviderResponse): string {
  const { response_digest: _digest, ...rest } = response as ProviderResponse;
  return sha256(canonicalJson(rest));
}

export const REQUEST_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['request_id', 'contract_version', 'contract_digest', 'task'],
  properties: {
    request_id: { type: 'string', pattern: REQUEST_ID.source, description: 'Caller-chosen idempotency key. Same id and same body returns the same response; same id and another body returns 409.' },
    contract_version: { type: 'string', pattern: CONTRACT_VERSION.source },
    contract_digest: { type: 'string', pattern: CONTRACT_DIGEST.source },
    task: {
      type: 'object',
      additionalProperties: false,
      required: ['domain', 'goal'],
      properties: {
        domain: { type: 'string', pattern: DOMAIN.source },
        goal: { type: 'string', minLength: 1, maxLength: 500, description: 'Informational. Never executed and not used for matching.' },
      },
    },
  },
});
export const RESPONSE_SCHEMA = Object.freeze({
  type: 'object',
  additionalProperties: false,
  required: ['request_id', 'status', 'provider', 'served_at', 'response_digest'],
  properties: {
    request_id: { type: 'string' },
    status: { enum: ['matched', 'no_match', 'incompatible'] },
    capsule: { type: 'object', description: 'Released public procedure capsule. Present only when status is matched. Untrusted until verified locally.' },
    attestation_summary: { type: 'object', required: ['capsule_digest', 'cases_passed', 'cases_total', 'evidence_mode', 'checker_id'] },
    attestation: { type: 'object', description: 'Optional signed checker attestation for local verification.' },
    reason: { type: 'string' },
    provider: { type: 'object', required: ['id', 'operator'] },
    served_at: { type: 'string', format: 'date-time' },
    response_digest: { type: 'string', description: 'SHA-256 hex over the canonical JSON of the response without this field.' },
  },
});

class HttpError extends Error {
  status: number;
  code: string;
  headers: Record<string, string>;
  constructor(status: number, code: string, message: string, headers: Record<string, string> = {}) {
    super(message);
    this.status = status;
    this.code = code;
    this.headers = headers;
  }
}

function send(res: ServerResponse, status: number, body: unknown, extra: Record<string, string> = {}): void {
  const text = typeof body === 'string' ? body : JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(text)),
    'cache-control': 'no-store',
    'x-content-type-options': 'nosniff',
    ...extra,
  });
  res.end(text);
}

function readBody(req: IncomingMessage, max: number): Promise<Buffer> {
  return new Promise((resolve, reject) => {
    const declared = req.headers['content-length'];
    if (declared !== undefined && Number(declared) > max) {
      reject(new HttpError(413, 'body_too_large', 'Request body too large', { connection: 'close' }));
      return;
    }
    const chunks: Buffer[] = [];
    let size = 0;
    let done = false;
    req.on('data', (chunk: Buffer) => {
      if (done) return;
      size += chunk.length;
      if (size > max) {
        done = true;
        chunks.length = 0;
        reject(new HttpError(413, 'body_too_large', 'Request body too large', { connection: 'close' }));
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!done) resolve(Buffer.concat(chunks));
    });
    req.on('error', error => {
      if (!done) reject(error);
    });
  });
}

interface ValidRequest {
  request_id: string;
  contract_version: string;
  contract_digest: string;
  task: { domain: string; goal: string };
}

function validateRequest(body: unknown): ValidRequest {
  if (!isRecord(body)) throw new HttpError(400, 'invalid_request', 'Body must be a JSON object');
  for (const key of Object.keys(body)) if (!REQUEST_FIELDS.includes(key)) throw new HttpError(400, 'unknown_field', `Unknown field: ${key.slice(0, 40)}`);
  const { request_id, contract_version, contract_digest, task } = body;
  if (typeof request_id !== 'string' || !REQUEST_ID.test(request_id)) throw new HttpError(400, 'invalid_request', 'request_id is invalid');
  if (typeof contract_version !== 'string' || !CONTRACT_VERSION.test(contract_version)) throw new HttpError(400, 'invalid_request', 'contract_version is invalid');
  if (typeof contract_digest !== 'string' || !CONTRACT_DIGEST.test(contract_digest)) throw new HttpError(400, 'invalid_request', 'contract_digest is invalid');
  if (!isRecord(task)) throw new HttpError(400, 'invalid_request', 'task must be an object');
  for (const key of Object.keys(task)) if (!TASK_FIELDS.includes(key)) throw new HttpError(400, 'unknown_field', `Unknown field: task.${key.slice(0, 40)}`);
  const { domain, goal } = task;
  if (typeof domain !== 'string' || !DOMAIN.test(domain)) throw new HttpError(400, 'invalid_request', 'task.domain is invalid');
  // eslint-disable-next-line no-control-regex
  if (typeof goal !== 'string' || goal.length < 1 || goal.length > 500 || /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/.test(goal)) throw new HttpError(400, 'invalid_request', 'task.goal is invalid');
  try {
    assertPublicSafe(goal);
  } catch {
    throw new HttpError(400, 'unsafe_request', 'task.goal must not contain secrets or personal data');
  }
  return { request_id, contract_version, contract_digest, task: { domain, goal } };
}

function validSummary(value: unknown): value is AttestationSummary {
  return (
    isRecord(value) &&
    Object.keys(value).every(key => ['capsule_digest', 'cases_passed', 'cases_total', 'evidence_mode', 'checker_id'].includes(key)) &&
    typeof value.capsule_digest === 'string' &&
    Number.isSafeInteger(value.cases_passed) &&
    Number.isSafeInteger(value.cases_total) &&
    (value.cases_total as number) >= 1 &&
    (value.cases_passed as number) >= 0 &&
    (value.cases_passed as number) <= (value.cases_total as number) &&
    (value.evidence_mode === 'synthetic' || value.evidence_mode === 'live') &&
    typeof value.checker_id === 'string' &&
    value.checker_id.length > 0
  );
}

function validAttestation(value: unknown): value is Attestation {
  if (!isRecord(value) || typeof value.signature !== 'string' || !value.signature) return false;
  const { signature: _signature, ...summary } = value;
  return validSummary(summary);
}

function isPublicCapsule(capsule: unknown): capsule is Capsule {
  return isRecord(capsule) && isRecord(capsule.scope) && capsule.scope.visibility === 'public' && isRecord(capsule.integrity);
}

export function createProviderHandler(options: ProviderHandlerOptions): (req: IncomingMessage, res: ServerResponse) => void {
  if (!options || !options.catalog || typeof options.catalog.find !== 'function' || typeof options.catalog.contracts !== 'function') throw new TypeError('catalog with find and contracts required');
  if (typeof options.verify !== 'function') throw new TypeError('verify function required');
  const limits = {
    maxBodyBytes: options.limits?.maxBodyBytes ?? DEFAULT_LIMITS.maxBodyBytes,
    rateLimit: options.limits?.rateLimit ?? DEFAULT_LIMITS.rateLimit,
    maxIdempotencyEntries: options.limits?.maxIdempotencyEntries ?? DEFAULT_LIMITS.maxIdempotencyEntries,
  };
  if (!Number.isSafeInteger(limits.maxBodyBytes) || limits.maxBodyBytes < 64) throw new TypeError('maxBodyBytes must be an integer of at least 64');
  if (!Number.isSafeInteger(limits.rateLimit.max) || limits.rateLimit.max < 1 || !Number.isSafeInteger(limits.rateLimit.windowMs) || limits.rateLimit.windowMs < 1) throw new TypeError('rateLimit needs positive integer max and windowMs');
  if (!Number.isSafeInteger(limits.maxIdempotencyEntries) || limits.maxIdempotencyEntries < 1) throw new TypeError('maxIdempotencyEntries must be a positive integer');
  const identity = {
    id: options.provider?.id ?? 'collective-provider-local',
    operator: options.provider?.operator ?? 'same-team',
    operator_relation: options.provider?.operator_relation ?? 'same_operator',
    data_kind: options.provider?.data_kind ?? 'synthetic',
  };
  const now = options.now ?? Date.now;
  const keyOf = options.rateLimitKey ?? ((req: IncomingMessage) => req.socket.remoteAddress ?? 'unknown');

  const capabilities = Object.freeze({
    name: PROVIDER_NAME,
    version: PROVIDER_VERSION,
    description: 'Looks up a released public procedure capsule for an exact API contract, runs the provider verifier on it and returns it as untrusted structured data.',
    provider: { id: identity.id, operator: identity.operator },
    operator_statement:
      identity.operator_relation === 'same_operator'
        ? 'The operator of this provider is the same team that operates the buying agents. This is an internal integration, not independent demand.'
        : 'The operator of this provider is independent of the buying agents.',
    data_statement:
      identity.data_kind === 'synthetic'
        ? 'All served data is synthetic. No customer or production data is involved.'
        : 'Served capsules were released from live data by a named reviewer; see each capsule for its evidence mode.',
    service: {
      method: 'POST',
      path: QUERY_PATH,
      content_type: 'application/json',
      request_schema: REQUEST_SCHEMA,
      response_schema: RESPONSE_SCHEMA,
      statuses: {
        matched: 'Exact contract match. capsule and attestation_summary are present. The capsule is untrusted until verified locally.',
        no_match: 'No released capsule for this domain and contract, or the verifier did not vouch for it.',
        incompatible: 'The domain is known but the requested contract version or digest differs. No near match is returned.',
      },
    },
    guarantees: ['No private fields are returned.', 'Nothing from the request is executed.', 'Unknown request fields are rejected.', 'response_digest lets the buyer detect a modified response.'],
    limits: { max_body_bytes: limits.maxBodyBytes, rate_limit: limits.rateLimit },
  });

  const rate = new Map<string, { start: number; count: number }>();
  function checkRate(req: IncomingMessage): void {
    const time = now();
    const key = keyOf(req);
    if (rate.size > 10_000) for (const [name, entry] of rate) if (time - entry.start >= limits.rateLimit.windowMs) rate.delete(name);
    const entry = rate.get(key);
    if (!entry || time - entry.start >= limits.rateLimit.windowMs) {
      rate.set(key, { start: time, count: 1 });
      return;
    }
    if (++entry.count > limits.rateLimit.max) {
      const wait = Math.max(1, Math.ceil((entry.start + limits.rateLimit.windowMs - time) / 1000));
      throw new HttpError(429, 'rate_limited', 'Too many requests', { 'retry-after': String(wait) });
    }
  }

  const seen = new Map<string, { bodyDigest: string; result: Promise<string> }>();
  function remember(id: string, bodyDigest: string, result: Promise<string>): void {
    seen.set(id, { bodyDigest, result });
    result.catch(() => {
      if (seen.get(id)?.result === result) seen.delete(id);
    });
    while (seen.size > limits.maxIdempotencyEntries) {
      const oldest = seen.keys().next().value;
      if (oldest === undefined) break;
      seen.delete(oldest);
    }
  }

  async function answer(request: ValidRequest): Promise<string> {
    const query: ContractQuery = { domain: request.task.domain, contract_version: request.contract_version, contract_digest: request.contract_digest };
    const base = { request_id: request.request_id, provider: { id: identity.id, operator: identity.operator }, served_at: new Date(now()).toISOString() };
    const finish = (response: Omit<ProviderResponse, 'response_digest'>): string => {
      const complete: ProviderResponse = { ...response, response_digest: responseDigest(response as ProviderResponse) };
      return JSON.stringify(complete);
    };
    const capsule = await options.catalog.find(query);
    if (capsule === null) {
      const known = await options.catalog.contracts(query.domain);
      const exact = known.some(item => item.contract_version === query.contract_version && item.contract_digest === query.contract_digest);
      if (known.length > 0 && !exact) return finish({ ...base, status: 'incompatible', reason: 'contract_mismatch' });
      return finish({ ...base, status: 'no_match', reason: 'no_released_capsule' });
    }
    // Defence in depth: the catalog must only hold released public capsules, and they must match the exact query.
    if (!isPublicCapsule(capsule) || capsule.environment?.domain !== query.domain || capsule.environment.contract_version !== query.contract_version || capsule.environment.contract_digest !== query.contract_digest) {
      throw new Error('catalog returned a capsule that does not match the query');
    }
    assertPublicSafe(capsule);
    let outcome: VerificationOutcome | undefined;
    try {
      outcome = await options.verify(capsule);
    } catch {
      outcome = undefined;
    }
    if (!outcome || outcome.passed !== true || !validSummary(outcome.summary) || outcome.summary.cases_passed !== outcome.summary.cases_total || outcome.summary.capsule_digest !== capsuleDigest(capsule)) {
      return finish({ ...base, status: 'no_match', reason: 'verification_not_passed' });
    }
    const matched: Omit<ProviderResponse, 'response_digest'> = { ...base, status: 'matched', capsule: structuredClone(capsule), attestation_summary: { ...outcome.summary } };
    if (outcome.attestation !== undefined) {
      if (!validAttestation(outcome.attestation)) throw new Error('verifier returned a malformed attestation');
      matched.attestation = { ...outcome.attestation };
    }
    return finish(matched);
  }

  async function handleQuery(req: IncomingMessage, res: ServerResponse): Promise<void> {
    checkRate(req);
    const type = String(req.headers['content-type'] ?? '').split(';')[0].trim().toLowerCase();
    if (type !== 'application/json') throw new HttpError(415, 'unsupported_media_type', 'Content-Type must be application/json');
    const raw = await readBody(req, limits.maxBodyBytes);
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw.toString('utf8'));
    } catch {
      throw new HttpError(400, 'invalid_json', 'Body is not valid JSON');
    }
    const request = validateRequest(parsed);
    const bodyDigest = sha256(canonicalJson(request));
    const existing = seen.get(request.request_id);
    if (existing) {
      if (existing.bodyDigest !== bodyDigest) throw new HttpError(409, 'request_id_conflict', 'request_id was already used with a different body');
      send(res, 200, await existing.result, { 'idempotent-replay': 'true' });
      return;
    }
    const result = answer(request);
    remember(request.request_id, bodyDigest, result);
    send(res, 200, await result);
  }

  async function route(req: IncomingMessage, res: ServerResponse): Promise<void> {
    const path = new URL(req.url ?? '/', 'http://provider.invalid').pathname;
    if (path === HEALTH_PATH || path === CAPABILITIES_PATH) {
      if (req.method !== 'GET') throw new HttpError(405, 'method_not_allowed', 'Use GET', { allow: 'GET' });
      if (path === CAPABILITIES_PATH) send(res, 200, capabilities);
      else send(res, 200, { status: 'ok', name: PROVIDER_NAME, version: PROVIDER_VERSION, provider: { id: identity.id, operator: identity.operator } });
      return;
    }
    if (path === QUERY_PATH) {
      if (req.method !== 'POST') throw new HttpError(405, 'method_not_allowed', 'Use POST', { allow: 'POST' });
      await handleQuery(req, res);
      return;
    }
    throw new HttpError(404, 'not_found', 'Unknown path');
  }

  return (req, res) => {
    route(req, res).catch((error: unknown) => {
      if (res.headersSent) {
        res.destroy();
        return;
      }
      if (error instanceof HttpError) {
        send(res, error.status, { error: error.code, message: error.message }, error.headers);
        return;
      }
      send(res, 500, { error: 'internal_error', message: 'Provider could not complete the request' });
    });
  };
}

function fail(message: string): never {
  throw new Error('Invalid provider response: ' + message);
}

// Buying side. Accepts only a structured JSON object, recomputes the digest and
// returns the capsule as untrusted data. Signature, attestation, applicability
// and lifecycle checks stay with the caller.
export function parseProviderResponse(untrusted: unknown, expected: { request_id?: string } = {}): ParsedProviderResponse {
  if (!isRecord(untrusted)) fail('a JSON object is required, free text is not accepted');
  let size: number;
  try {
    size = Buffer.byteLength(canonicalJson(untrusted));
  } catch {
    return fail('not JSON data');
  }
  if (size > MAX_RESPONSE_BYTES) fail('too large');
  for (const key of Object.keys(untrusted)) if (!RESPONSE_FIELDS.has(key)) fail(`unknown field ${key.slice(0, 40)}`);
  const { request_id, status, capsule, attestation_summary, attestation, reason, provider, served_at, response_digest } = untrusted;
  if (typeof request_id !== 'string' || !REQUEST_ID.test(request_id)) fail('request_id');
  if (expected.request_id !== undefined && expected.request_id !== request_id) fail('request_id does not match the request');
  if (status !== 'matched' && status !== 'no_match' && status !== 'incompatible') fail('status');
  if (!isRecord(provider) || Object.keys(provider).length !== 2 || typeof provider.id !== 'string' || !provider.id || typeof provider.operator !== 'string' || !provider.operator) fail('provider');
  if (typeof served_at !== 'string' || !Number.isFinite(Date.parse(served_at))) fail('served_at');
  if (reason !== undefined && (typeof reason !== 'string' || reason.length > 64)) fail('reason');
  if (typeof response_digest !== 'string' || !/^[0-9a-f]{64}$/.test(response_digest)) fail('response_digest');
  let computed: string;
  try {
    computed = responseDigest(untrusted as unknown as ProviderResponse);
  } catch {
    return fail('not JSON data');
  }
  if (computed !== response_digest) fail('response_digest does not match the content');
  if (status === 'matched') {
    if (!isRecord(capsule)) fail('matched response needs a capsule');
    if (!validSummary(attestation_summary)) fail('matched response needs an attestation_summary');
    if (attestation !== undefined && !validAttestation(attestation)) fail('attestation');
    assertCapsuleShape(capsule);
    if (attestation_summary.capsule_digest !== capsuleDigest(capsule as unknown as Capsule)) fail('attestation_summary is not bound to the capsule');
    try {
      assertPublicSafe(capsule);
    } catch {
      fail('capsule contains sensitive content');
    }
  } else if (capsule !== undefined || attestation_summary !== undefined || attestation !== undefined) {
    fail('capsule data is only allowed when status is matched');
  }
  return Object.freeze({
    request_id,
    status,
    ...(capsule === undefined ? {} : { capsule: structuredClone(capsule) as unknown as Capsule }),
    ...(attestation_summary === undefined ? {} : { attestation_summary: { ...(attestation_summary as AttestationSummary) } }),
    ...(attestation === undefined ? {} : { attestation: { ...(attestation as Attestation) } }),
    ...(reason === undefined ? {} : { reason }),
    provider: { id: provider.id, operator: provider.operator },
    served_at,
    response_digest,
    trusted: false as const,
  });
}

function assertCapsuleShape(capsule: Record<string, unknown>): void {
  if (capsule.kind !== 'procedure' || typeof capsule.capsule_id !== 'string' || !capsule.capsule_id || !Number.isSafeInteger(capsule.version) || (capsule.version as number) < 1) fail('capsule header');
  if (!isRecord(capsule.scope) || capsule.scope.visibility !== 'public') fail('capsule is not marked public');
  const env = capsule.environment;
  if (!isRecord(env)) fail('capsule environment');
  for (const field of ['domain', 'contract_digest', 'contract_version', 'runner_fingerprint', 'capability_fingerprint']) if (typeof env[field] !== 'string' || !env[field]) fail('capsule environment');
  if (!isRecord(capsule.applicability) || capsule.applicability.domain !== env.domain) fail('capsule applicability');
  if (!isRecord(capsule.validity) || typeof capsule.validity.expires_at !== 'string') fail('capsule validity');
  const integrity = capsule.integrity;
  if (!isRecord(integrity) || integrity.algorithm !== 'Ed25519-SHA256' || typeof integrity.key_id !== 'string' || typeof integrity.digest !== 'string' || typeof integrity.signature !== 'string') fail('capsule integrity');
  try {
    assertProcedure(capsule.procedure);
  } catch {
    fail('capsule procedure is not a valid bounded procedure');
  }
}
