import { createHmac, randomUUID, type KeyObject } from 'node:crypto';
import { assertProcedure, type Procedure, type Step } from './runtime.mts';
import { capsuleDigest, signCapsule, verifyCapsule, type Capsule } from './memory.mts';

// Public release gate (spec 14.3, ADR-008). A private capsule is never sent out
// as is. Releasing builds a NEW capsule from an allowlist of fields, signs it
// again and writes an audit record. Pattern checks only ever REFUSE a release;
// nothing is "cleaned" and then sent.

export const DEFAULT_PUBLIC_OPERATIONS: readonly string[] = Object.freeze(['inventory.list', 'inventory.filter']);

export interface Reviewer {
  id: string;
  kind: 'human' | 'policy';
}
export interface Rights {
  public_sharing: boolean;
  license?: string;
}
export interface ApprovedScope {
  tenant: string;
  collective: string;
}
export interface ReleaseOptions {
  reviewer: Reviewer;
  rights: Rights;
  // The private scope the reviewer approved for public release. It must equal the capsule scope.
  approvedScope: ApprovedScope;
  publicProducerRef: string;
  signingKey: KeyObject;
  keyId: string;
  // HMAC secret for audit digests. Keeps the private digest out of the audit record.
  auditSecret: string | Buffer;
  publicOperations?: readonly string[];
  // Tenant ids, internal object ids and similar values that must never appear in the release.
  forbiddenLiterals?: readonly string[];
  // Optional trusted source keys: if given, the private capsule signature must verify.
  sourceKeys?: ReadonlyMap<string, KeyObject>;
  now?: () => Date;
}
export interface ReleaseAudit {
  release_id: string;
  at: string;
  reviewer: Reviewer;
  source_digest_hmac: string;
  public_digest: string;
  public_capsule_id: string;
  removed_fields: string[];
}
export type PublicCapsule = Capsule & {
  rights: { public_sharing: true; license?: string };
  lineage: { derived_from: string[]; producer: string };
};
export type ReleaseResult =
  | { released: true; capsule: PublicCapsule; audit: ReleaseAudit }
  | { released: false; reasons: string[] };

export interface ScanOptions {
  forbiddenLiterals?: readonly string[];
}

const SCAN_PATTERNS: ReadonlyArray<{ code: string; re: RegExp }> = [
  { code: 'url_credentials', re: /[a-z][a-z0-9+.-]*:\/\/[^\s/?#@]*@/i },
  {
    code: 'url_signed_query',
    re: /https?:\/\/[^\s]*[?&](?:x-amz-[a-z-]+|x-goog-[a-z-]+|sig|signature|token|access_token|id_token|api[_-]?key|apikey|key|secret|sas|se|sv|sp|expires|policy|key-pair-id|auth|authorization|jwt)=/i,
  },
  {
    code: 'internal_host',
    re: /\blocalhost\b|\b[a-z0-9-]+(?:\.[a-z0-9-]+)*\.(?:internal|local|localdomain|lan|corp|intranet|home|private|svc)\b|\bhttps?:\/\/[^\s/.:?#]+(?=[/:?#\s]|$)/i,
  },
  {
    code: 'private_ip',
    re: /\b(?:10\.\d{1,3}\.\d{1,3}\.\d{1,3}|127\.\d{1,3}\.\d{1,3}\.\d{1,3}|192\.168\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|169\.254\.\d{1,3}\.\d{1,3}|0\.0\.0\.0)\b|(?<![\w:])(?:::1|f[cd][0-9a-f]{2}:[0-9a-f:]+|fe80:[0-9a-f:]*)(?![\w:])/i,
  },
  { code: 'bearer_token', re: /\bbearer\s+(?=[A-Za-z0-9._~+/-]*\d)[A-Za-z0-9._~+/-]{8,}/i },
  { code: 'jwt', re: /\beyJ[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]{6,}\.[A-Za-z0-9_-]*/ },
  { code: 'private_key_block', re: /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/ },
  {
    code: 'key_like',
    re: /\b(?:AKIA|ASIA)[0-9A-Z]{16}\b|\bsk-[A-Za-z0-9_-]{20,}|\bgh[pousr]_[A-Za-z0-9]{30,}|\bxox[abprs]-[A-Za-z0-9-]{10,}|\bAIza[0-9A-Za-z_-]{35}\b|\b0x[0-9a-fA-F]{64}\b/,
  },
  {
    code: 'secret_assignment',
    re: /\b(?:api[_-]?key|secret|password|passwd|pwd|token|private[_-]?key|authorization|auth[_-]?token|client[_-]?secret)\b["']?\s*[:=]\s*["']?[^\s"',;]{4,}/i,
  },
  { code: 'email', re: /[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/ },
];
const SECRET_KEY_NAME = /^(?:token|(?:.*[_-])?(?:secret|password|passwd|api[_-]?key|apikey|private[_-]?key|access[_-]?token|auth[_-]?token|authorization|credentials?|bearer)(?:[_-].*)?)$/i;
const MAX_DEPTH = 64;
const MAX_NODES = 200_000;
const RESERVED_REVIEWER_IDS = /^(?:unknown|none|n\/a|na|anonymous|auto|automatic|llm|model|ai|system|test)$/i;

function scanVariants(text: string): string[] {
  const variants = new Set<string>([text]);
  let normalized = text.normalize('NFKC').replace(/[​-‍⁠﻿]/g, '');
  variants.add(normalized);
  try {
    normalized = decodeURIComponent(normalized);
    variants.add(normalized);
  } catch {
    // Not percent-encoded text; the plain variants are enough.
  }
  return [...variants];
}

function scanString(text: string, literals: readonly string[]): string[] {
  const codes = new Set<string>();
  const variants = scanVariants(text);
  for (const variant of variants) {
    for (const { code, re } of SCAN_PATTERNS) if (re.test(variant)) codes.add(code);
    const lower = variant.toLowerCase();
    for (const literal of literals) if (lower.includes(literal)) codes.add('forbidden_literal');
  }
  return [...codes];
}

function normalizeLiterals(literals: readonly string[] | undefined): string[] {
  if (literals === undefined) return [];
  if (!Array.isArray(literals)) throw new TypeError('forbiddenLiterals must be an array');
  return literals.map(literal => {
    if (typeof literal !== 'string' || literal.trim().length < 3) throw new TypeError('forbidden literals must be strings of at least 3 characters');
    return literal.normalize('NFKC').toLowerCase();
  });
}

function segment(key: string, literals: readonly string[]): string {
  return /^[A-Za-z0-9_-]{1,40}$/.test(key) && scanString(key, literals).length === 0 ? key : '<key>';
}

// Returns finding codes with a JSON path, never the matched text.
export function findPublicUnsafe(value: unknown, options: ScanOptions = {}): string[] {
  const literals = normalizeLiterals(options.forbiddenLiterals);
  const findings = new Set<string>();
  const seen = new Set<object>();
  let nodes = 0;
  function visit(node: unknown, path: string, depth: number): void {
    if (++nodes > MAX_NODES) {
      findings.add('too_large@' + path);
      return;
    }
    if (depth > MAX_DEPTH) {
      findings.add('too_deep@' + path);
      return;
    }
    if (node === null || typeof node === 'boolean') return;
    if (typeof node === 'number') {
      if (!Number.isFinite(node)) findings.add('non_json_value@' + path);
      return;
    }
    if (typeof node === 'string') {
      for (const code of scanString(node, literals)) findings.add(`${code}@${path}`);
      return;
    }
    if (typeof node !== 'object') {
      findings.add('non_json_value@' + path);
      return;
    }
    if (seen.has(node)) {
      findings.add('non_json_value@' + path);
      return;
    }
    seen.add(node);
    if (Array.isArray(node)) {
      node.forEach((child, index) => visit(child, `${path}[${index}]`, depth + 1));
    } else {
      for (const [key, child] of Object.entries(node)) {
        const keyFindings = scanString(key, literals);
        const childPath = `${path}.${keyFindings.length > 0 ? '<key>' : segment(key, literals)}`;
        for (const code of keyFindings) findings.add(`${code}@${childPath}`);
        if (SECRET_KEY_NAME.test(key) && child !== null && child !== '' && child !== false) findings.add(`secret_key_name@${childPath}`);
        visit(child, childPath, depth + 1);
      }
    }
    seen.delete(node);
  }
  visit(value, '$', 0);
  return [...findings].sort();
}

// Reusable guard for outbound payloads (for example Telegraph requests).
export function assertPublicSafe(value: unknown, options: ScanOptions = {}): void {
  const findings = findPublicUnsafe(value, options);
  if (findings.length > 0) throw new Error('Public safety check failed: ' + findings.slice(0, 5).join(', '));
}

function operationsOf(steps: readonly Step[], found: Set<string>): void {
  for (const step of steps) {
    if (step.op === 'call' && typeof step.operation_id === 'string') found.add(step.operation_id);
    else if (step.op === 'call') found.add('<missing>');
    if (Array.isArray(step.steps)) operationsOf(step.steps, found);
  }
}

function pick(source: unknown, allowed: readonly string[], prefix: string, removed: string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  if (source === null || typeof source !== 'object' || Array.isArray(source)) return result;
  for (const [key, value] of Object.entries(source)) {
    if (allowed.includes(key)) result[key] = structuredClone(value);
    else removed.push(`${prefix}.${key}`);
  }
  return result;
}

const TOP_LEVEL = new Set(['kind', 'capsule_id', 'version', 'scope', 'environment', 'applicability', 'validity', 'procedure', 'provenance_roots', 'integrity']);

function secretBytes(secret: unknown): Buffer {
  const bytes = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : Buffer.isBuffer(secret) ? secret : undefined;
  if (!bytes || bytes.length < 16) throw new TypeError('auditSecret must be at least 16 bytes');
  return bytes;
}

export function createPublicRelease(capsule: Capsule, options: ReleaseOptions): ReleaseResult {
  if (!options || typeof options !== 'object') throw new TypeError('release options required');
  if (typeof options.keyId !== 'string' || !options.keyId) throw new TypeError('keyId required');
  if (!options.signingKey || typeof options.signingKey !== 'object') throw new TypeError('signingKey required');
  if (typeof options.publicProducerRef !== 'string' || !/^[A-Za-z0-9._:-]{3,100}$/.test(options.publicProducerRef)) throw new TypeError('publicProducerRef must be an opaque public reference');
  const secret = secretBytes(options.auditSecret);
  const operations = new Set(options.publicOperations ?? DEFAULT_PUBLIC_OPERATIONS);
  const literals = normalizeLiterals(options.forbiddenLiterals);
  const now = options.now ?? (() => new Date());
  if (!capsule || typeof capsule !== 'object') throw new TypeError('capsule required');

  const reasons = new Set<string>();
  const reviewer = options.reviewer;
  if (!reviewer || typeof reviewer.id !== 'string' || !reviewer.id.trim() || reviewer.id.length > 120 || !['human', 'policy'].includes(reviewer.kind) || RESERVED_REVIEWER_IDS.test(reviewer.id.trim())) {
    reasons.add('reviewer_required');
  }
  if (!options.rights || options.rights.public_sharing !== true) reasons.add('rights_not_public');
  if (options.rights?.license !== undefined && (typeof options.rights.license !== 'string' || !options.rights.license.trim())) reasons.add('rights_not_public');
  const approved = options.approvedScope;
  if (!approved || !capsule.scope || approved.tenant !== capsule.scope.tenant || approved.collective !== capsule.scope.collective || !approved.tenant || !approved.collective) {
    reasons.add('scope_not_approved_for_public');
  }

  let structurallyValid = true;
  try {
    if (capsule.kind !== 'procedure' || typeof capsule.capsule_id !== 'string' || !capsule.capsule_id || !Number.isSafeInteger(capsule.version) || capsule.version < 1) throw new Error('shape');
    assertProcedure(capsule.procedure);
    for (const field of ['domain', 'contract_digest', 'contract_version', 'runner_fingerprint', 'capability_fingerprint'] as const) {
      if (typeof capsule.environment?.[field] !== 'string' || !capsule.environment[field]) throw new Error('environment');
    }
    if (capsule.applicability?.domain !== capsule.environment.domain) throw new Error('applicability');
    capsuleDigest(capsule);
  } catch {
    structurallyValid = false;
    reasons.add('invalid_capsule');
  }
  if (structurallyValid) {
    const expiry = Date.parse(capsule.validity?.expires_at);
    if (!Number.isFinite(expiry) || expiry <= now().getTime()) reasons.add('capsule_expired');
    if (options.sourceKeys && !verifyCapsule(capsule, options.sourceKeys)) reasons.add('source_signature_invalid');
    const used = new Set<string>();
    operationsOf((capsule.procedure as Procedure).steps, used);
    for (const operation of used) if (!operations.has(operation)) reasons.add(`operation_not_public:${operation.slice(0, 64)}`);
  }
  if (!structurallyValid) return { released: false, reasons: [...reasons].sort() };

  // Secret/PII patterns are checked on everything the private capsule carries, not only on what is copied.
  const { integrity: _integrity, ...sourcePayload } = capsule;
  for (const finding of findPublicUnsafe(sourcePayload)) reasons.add('sensitive_content:' + finding);

  const removed: string[] = [];
  for (const key of Object.keys(capsule)) if (!TOP_LEVEL.has(key)) removed.push(key);
  if (capsule.provenance_roots !== undefined) removed.push('provenance_roots');
  removed.push('scope', 'capsule_id');
  const sourceDigest = capsuleDigest(capsule);
  const lineageRef = 'pubsrc-' + createHmac('sha256', secret).update('lineage|' + sourceDigest).digest('hex').slice(0, 32);
  const procedureOut = pick(capsule.procedure, ['steps'], 'procedure', removed);
  const candidate = {
    kind: 'procedure' as const,
    capsule_id: 'pub-' + randomUUID(),
    version: 1,
    scope: { tenant: 'public', collective: 'public', visibility: 'public' },
    environment: pick(capsule.environment, ['domain', 'contract_digest', 'contract_version', 'runner_fingerprint', 'capability_fingerprint'], 'environment', removed),
    applicability: pick(capsule.applicability, ['domain', 'read_write_class', 'required_conditions', 'forbidden_conditions'], 'applicability', removed),
    validity: pick(capsule.validity, ['expires_at'], 'validity', removed),
    procedure: procedureOut,
    rights: options.rights?.license === undefined ? { public_sharing: true } : { public_sharing: true, license: options.rights.license },
    lineage: { derived_from: [lineageRef], producer: options.publicProducerRef },
  };

  // Identifiers of the private side must not reach the public artifact, whatever the caller listed.
  const privateIds = [capsule.capsule_id, capsule.scope?.tenant, capsule.scope?.collective, capsule.integrity?.key_id, ...(capsule.provenance_roots ?? [])]
    .filter((id): id is string => typeof id === 'string' && id.length >= 3)
    .map(id => id.normalize('NFKC').toLowerCase());
  for (const finding of findPublicUnsafe(candidate, { forbiddenLiterals: [...literals, ...privateIds] })) reasons.add('sensitive_content:' + finding);

  if (reasons.size > 0) return { released: false, reasons: [...reasons].sort() };

  const released = signCapsule(candidate as unknown as Omit<Capsule, 'integrity'>, options.signingKey, options.keyId) as PublicCapsule;
  const publicDigest = capsuleDigest(released);
  const audit: ReleaseAudit = {
    release_id: randomUUID(),
    at: now().toISOString(),
    reviewer: { id: reviewer.id.trim(), kind: reviewer.kind },
    source_digest_hmac: createHmac('sha256', secret).update('source|' + sourceDigest).digest('hex'),
    public_digest: publicDigest,
    public_capsule_id: released.capsule_id,
    removed_fields: [...new Set(removed)].sort(),
  };
  return { released: true, capsule: released, audit: Object.freeze(audit) };
}
