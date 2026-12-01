import { assertProcedure } from './runtime.mts';
import type { Procedure } from './runtime.mts';
import { createHash, sign, verify, type KeyObject } from 'node:crypto';

export type EvidenceMode = 'synthetic' | 'live';
export interface Capsule {
  capsule_id: string; version: number; kind: 'procedure';
  scope: { tenant: string; collective: string; [key: string]: unknown };
  environment: { domain: string; contract_digest: string; contract_version: string; runner_fingerprint: string; capability_fingerprint: string; [key: string]: unknown };
  applicability: { domain: string; read_write_class?: string; required_conditions?: string[]; forbidden_conditions?: string[]; [key: string]: unknown };
  validity: { expires_at: string; [key: string]: unknown };
  procedure: Procedure;
  provenance_roots?: string[]; integrity: { algorithm: 'Ed25519-SHA256'; key_id: string; digest: string; signature: string };
}
export interface Attestation { capsule_digest: string; cases_passed: number; cases_total: number; evidence_mode: EvidenceMode; checker_id: string; signature: string }
export interface Context { domain: string; contract_digest: string; contract_version: string; runner_fingerprint: string; capability_fingerprint: string; read_write_class?: string; conditions?: string[] }
export interface Access { tenant: string; collective: string }
export interface Outcome { capsule_id?: string; recorded_at?: string; [key: string]: unknown }
interface JsonObject { [key: string]: JsonValue }
type JsonValue = null | boolean | number | string | JsonValue[] | JsonObject;
type KeyRegistry = ReadonlyMap<string, KeyObject> | Readonly<Record<string, KeyObject>>;

function validateJson(value: unknown, seen = new Set<object>()): asserts value is JsonValue {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') return;
  if (typeof value === 'number' && Number.isFinite(value)) return;
  if (typeof value !== 'object' || seen.has(value)) throw new TypeError('payload must be finite JSON data');
  seen.add(value);
  if (Array.isArray(value)) value.forEach(v => validateJson(v, seen));
  else {
    if (Object.getPrototypeOf(value) !== Object.prototype) throw new TypeError('payload must be plain JSON');
    for (const [key, child] of Object.entries(value)) { if (child === undefined) throw new TypeError('undefined is not JSON'); validateJson(child, seen); }
  }
  seen.delete(value);
}
function canonical(value: unknown): string {
  validateJson(value);
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value !== null && typeof value === 'object') return `{${Object.keys(value).sort().map(k => `${JSON.stringify(k)}:${canonical((value as JsonObject)[k])}`).join(',')}}`;
  return JSON.stringify(value) as string;
}
function payloadOf(capsule: Capsule): Omit<Capsule, 'integrity'> { const { integrity: _integrity, ...payload } = capsule; return payload; }
function freezeDeep<T>(value: T): T { if (value !== null && typeof value === 'object') { Object.values(value).forEach(freezeDeep); Object.freeze(value); } return value; }
function getKey(keys: KeyRegistry, id: string): KeyObject | undefined { if (keys instanceof Map) return keys.get(id); return (keys as Readonly<Record<string, KeyObject>>)[id]; }
export const capsuleDigest = (capsule: Capsule): string => createHash('sha256').update(canonical(payloadOf(capsule))).digest('hex');
export function signCapsule(payload: Omit<Capsule, 'integrity'>, privateKey: KeyObject, keyId: string): Capsule {
  if (!payload || payload.kind !== 'procedure' || !keyId) throw new TypeError('procedure and key id required');
  const body: Omit<Capsule, 'integrity'> = structuredClone(payload); validateJson(body as unknown);
  return freezeDeep({ ...body, integrity: { algorithm: 'Ed25519-SHA256', key_id: keyId, digest: createHash('sha256').update(canonical(body)).digest('hex'), signature: sign(null, Buffer.from(canonical(body)), privateKey).toString('base64') } } as Capsule);
}
export function verifyCapsule(capsule: Capsule, keys: KeyRegistry, revoked: ReadonlySet<string> = new Set()): boolean {
  try { const id = capsule?.integrity?.key_id, key = id ? getKey(keys, id) : undefined; if (!key || revoked.has(id) || capsule.integrity.algorithm !== 'Ed25519-SHA256') return false; const body = payloadOf(capsule), bytes = Buffer.from(canonical(body)); return capsule.integrity.digest === createHash('sha256').update(canonical(body)).digest('hex') && verify(null, bytes, key, Buffer.from(capsule.integrity.signature, 'base64')); } catch { return false; }
}
export function isApplicable(capsule: Capsule, context: Context | undefined): boolean {
  if (!context || !capsule?.environment || !capsule?.applicability || !context.domain || !context.contract_digest || !context.contract_version || !context.runner_fingerprint || !context.capability_fingerprint) return false;
  const a = capsule.applicability, e = capsule.environment, expiry = Date.parse(capsule.validity?.expires_at);
  return Number.isFinite(expiry) && expiry > Date.now() && e.domain === context.domain && e.contract_digest === context.contract_digest && e.contract_version === context.contract_version && e.runner_fingerprint === context.runner_fingerprint && e.capability_fingerprint === context.capability_fingerprint && a.domain === context.domain && (!a.read_write_class || a.read_write_class === context.read_write_class) && !(a.forbidden_conditions ?? []).some(x => context.conditions?.includes(x)) && (a.required_conditions ?? []).every(x => context.conditions?.includes(x));
}
function validatePublication(capsule: Capsule): void {
  if (typeof capsule.capsule_id !== 'string' || !capsule.capsule_id || !Number.isSafeInteger(capsule.version) || capsule.version < 1) throw Error('Capsule id and positive version required');
  if (!capsule.scope?.tenant || !capsule.scope.collective) throw Error('Tenant and collective scope required');
  for (const field of ['domain', 'contract_digest', 'contract_version', 'runner_fingerprint', 'capability_fingerprint'] as const) if (typeof capsule.environment?.[field] !== 'string' || !capsule.environment[field]) throw Error('Complete environment required');
  if (capsule.applicability?.domain !== capsule.environment.domain) throw Error('Applicability domain mismatch');
  if (!Array.isArray(capsule.procedure?.steps) || !capsule.procedure.steps.length) throw Error('Procedure steps required');
  assertProcedure(capsule.procedure);
  const expiry = Date.parse(capsule.validity?.expires_at); if (!Number.isFinite(expiry) || expiry <= Date.now()) throw Error('Unexpired validity required');
}
export function signAttestation(capsule: Capsule, fields: { casesPassed: number; casesTotal: number; mode: EvidenceMode; checkerId: string }, privateKey: KeyObject): Attestation {
  const payload = { capsule_digest: capsuleDigest(capsule), cases_passed: fields.casesPassed, cases_total: fields.casesTotal, evidence_mode: fields.mode, checker_id: fields.checkerId };
  validateJson(payload);
  return freezeDeep({ ...payload, signature: sign(null, Buffer.from(canonical(payload)), privateKey).toString('base64') });
}
export function verifyAttestation(capsule: Capsule, attestation: Attestation, checkerKeys: ReadonlyMap<string, KeyObject>, mode: EvidenceMode): boolean {
  try { if (!attestation || attestation.capsule_digest !== capsuleDigest(capsule) || attestation.evidence_mode !== mode || !Number.isSafeInteger(attestation.cases_total) || attestation.cases_total < 1 || attestation.cases_passed !== attestation.cases_total) return false; const key = checkerKeys.get(attestation.checker_id); if (!key || attestation.checker_id === capsule.integrity.key_id) return false; const { signature, ...payload } = attestation; return verify(null, Buffer.from(canonical(payload)), key, Buffer.from(signature, 'base64')); } catch { return false; }
}
interface StoredItem { capsule: Capsule; attestation: Attestation; status: 'active' | 'revoked'; reason?: string }
export class CollectiveMemory {
  #keys: Map<string, KeyObject>; #checkerKeys: Map<string, KeyObject>; #mode: EvidenceMode; #revokedKeys: Set<string>; #items = new Map<string, StoredItem>(); #outcomes: Outcome[] = [];
  constructor(options: { keys: KeyRegistry; checkerKeys?: ReadonlyMap<string, KeyObject>; mode?: EvidenceMode; revokedKeys?: ReadonlySet<string> }) {
    if (!options?.keys) throw Error('Trusted key registry required');
    const mode = options.mode ?? 'synthetic'; if (!['synthetic', 'live'].includes(mode)) throw Error('Invalid evidence mode');
    this.#keys = new Map(options.keys instanceof Map ? options.keys : Object.entries(options.keys)); this.#checkerKeys = new Map(options.checkerKeys ?? []); this.#mode = mode; this.#revokedKeys = new Set(options.revokedKeys ?? []);
  }
  revokeKey(id: string): void { this.#revokedKeys.add(id); }
  publish(capsule: Capsule, attestation: Attestation): void {
    validatePublication(capsule); if (!verifyCapsule(capsule, this.#keys, this.#revokedKeys)) throw Error('Invalid or untrusted signature');
    if (!verifyAttestation(capsule, attestation, this.#checkerKeys, this.#mode) || this.#revokedKeys.has(attestation.checker_id)) throw Error('Verified checker attestation required');
    const author = this.#keys.get(capsule.integrity.key_id), checker = this.#checkerKeys.get(attestation.checker_id);
    if (!author || !checker || author.export({ type: 'spki', format: 'der' }).equals(checker.export({ type: 'spki', format: 'der' }))) throw Error('Author cannot attest its own capsule');
    if (this.#items.has(capsule.capsule_id)) throw Error('Capsule already exists'); this.#items.set(capsule.capsule_id, { capsule: freezeDeep(structuredClone(capsule)), attestation: freezeDeep(structuredClone(attestation)), status: 'active' });
  }
  search(context: Context, access: Access): Capsule[] {
    if (!access?.tenant || !access?.collective) throw Error('Authenticated tenant and collective required');
    return [...this.#items.values()].filter(item => item.status === 'active' && !this.#revokedKeys.has(item.attestation.checker_id) && verifyCapsule(item.capsule, this.#keys, this.#revokedKeys) && item.capsule.scope.tenant === access.tenant && item.capsule.scope.collective === access.collective && isApplicable(item.capsule, context)).map(item => structuredClone(item.capsule));
  }
  #authorizedItem(id: string, access: Access): StoredItem | undefined {
    if (!access || typeof access.tenant !== 'string' || !access.tenant || typeof access.collective !== 'string' || !access.collective) throw Error('Authenticated tenant and collective required');
    const item = this.#items.get(id);
    return item?.capsule.scope.tenant === access.tenant && item.capsule.scope.collective === access.collective ? item : undefined;
  }
  revoke(id: string, reason: string, access: Access): boolean { const item = this.#authorizedItem(id, access); if (!item) return false; item.status = 'revoked'; item.reason = String(reason); return true; }
  recordOutcome(id: string, outcome: Outcome, access: Access): boolean { if (!this.#authorizedItem(id, access)) return false; this.#outcomes.push(freezeDeep({ ...structuredClone(outcome), capsule_id: id, recorded_at: new Date().toISOString() })); return true; }
  outcomes(id: string, access: Access): Outcome[] { if (!this.#authorizedItem(id, access)) return []; return this.#outcomes.filter(item => item.capsule_id === id).map(item => structuredClone(item)); }
  provenance(id: string, access: Access): string[] { return structuredClone(this.#authorizedItem(id, access)?.capsule.provenance_roots ?? []); }
}
