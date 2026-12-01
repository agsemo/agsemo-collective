import { randomUUID, verify, type KeyObject } from 'node:crypto';
import { capsuleDigest, verifyCapsule, type Attestation, type Capsule, type EvidenceMode } from './memory.mts';

// The lifecycle of a capsule version lives here, outside the signed payload (ADR-003).
// Nothing in this module rewrites a capsule, a verification or a history entry.

export type LifecycleState = 'candidate' | 'quarantined' | 'tested' | 'published' | 'disputed' | 'stale' | 'revoked' | 'superseded';
export type EvidenceLevel = 'self_reported' | 'reproduced' | 'heldout' | 'independent_operator';
export type VerificationResult = 'passed' | 'failed' | 'inconclusive';
export type RevokeSeverity = 'minor' | 'major' | 'critical';

export const LIFECYCLE_STATES: readonly LifecycleState[] = ['candidate', 'quarantined', 'tested', 'published', 'disputed', 'stale', 'revoked', 'superseded'];
export const EVIDENCE_LEVELS: readonly EvidenceLevel[] = ['self_reported', 'reproduced', 'heldout', 'independent_operator'];

// Revocation is also allowed for candidate/quarantined records so a poisoned submission can be
// killed before it is ever tested. `disputed -> tested` is reachable only through a new passing verification.
export const ALLOWED_TRANSITIONS: Readonly<Record<LifecycleState, readonly LifecycleState[]>> = Object.freeze({
  candidate: ['quarantined', 'revoked'],
  quarantined: ['tested', 'revoked'],
  tested: ['published', 'disputed', 'stale', 'revoked', 'superseded'],
  published: ['disputed', 'stale', 'revoked', 'superseded'],
  disputed: ['tested', 'stale', 'revoked', 'superseded'],
  stale: ['revoked', 'superseded'],
  superseded: ['revoked'],
  revoked: [],
});

export function canTransition(from: LifecycleState, to: LifecycleState): boolean {
  return ALLOWED_TRANSITIONS[from]?.includes(to) === true;
}

export function assertTransition(from: LifecycleState, to: LifecycleState): void {
  if (!canTransition(from, to)) throw new Error('Transition not allowed');
}

export interface CapsuleRef {
  tenant: string;
  capsule_id: string;
  version: number;
}

export interface VerificationInput {
  attestation: Attestation;
  evidenceLevel: EvidenceLevel;
  checkerId: string;
  casesPassed: number;
  casesTotal: number;
  heldout: boolean;
  sameOperator: boolean;
  manifest: Record<string, unknown>;
  actor?: string;
}

export interface VerificationRecord {
  verification_id: string;
  recorded_at: string;
  capsule_digest: string;
  attestation: Attestation;
  evidence_level: EvidenceLevel;
  checker_id: string;
  cases_passed: number;
  cases_total: number;
  heldout: boolean;
  same_operator: boolean;
  manifest: Record<string, unknown>;
  result: VerificationResult;
  // True when the record was produced by the capsule author's own key: it is kept, but never promotes.
  author_self_attested: boolean;
  // True when the record may promote and may satisfy the publication gate.
  qualifying: boolean;
}

export interface HistoryEntry {
  at: string;
  from: LifecycleState | null;
  to: LifecycleState;
  actor: string;
  reason: string;
}

export interface EvidenceSummary {
  // Counts of passing verification records. Separate signals, never combined into one score.
  self_reported: number;
  reproduced: number;
  heldout: number;
  independent_operator: number;
}

export interface LifecycleStatus {
  state: LifecycleState;
  version: number;
  digest: string;
  evidence: EvidenceSummary;
  verifications: VerificationRecord[];
  history: HistoryEntry[];
  canExecute: boolean;
  blockedReason: string | null;
  superseded_by: number | null;
  revocation: { reason: string; severity: RevokeSeverity; at: string } | null;
}

export type LifecycleEventType =
  | 'lifecycle.proposed'
  | 'lifecycle.quarantined'
  | 'lifecycle.verification_recorded'
  | 'lifecycle.tested'
  | 'lifecycle.published'
  | 'lifecycle.disputed'
  | 'lifecycle.stale'
  | 'lifecycle.revoked'
  | 'lifecycle.superseded';

export interface LifecycleEvent {
  event_id: string;
  type: LifecycleEventType;
  tenant_id: string;
  aggregate_id: string;
  aggregate_version: number;
  occurred_at: string;
  payload: Record<string, unknown>;
}

export interface PublishPolicy {
  // When set, the capsule's collective must be one of these.
  collectives?: readonly string[];
  requireHeldout?: boolean;
  requireIndependentOperator?: boolean;
}

export interface PublishDecision {
  published: boolean;
  // Stable reason codes; empty when published.
  reasons: string[];
  state: LifecycleState;
}

export interface RunnableDecision {
  runnable: boolean;
  reason: string | null;
}

export interface LifecycleOptions {
  // Trusted author keys, by key id: the capsule signature is verified when a candidate is proposed.
  keys: ReadonlyMap<string, KeyObject>;
  // Trusted checker keys, by checker id: attestation signatures are verified before a record is stored.
  checkerKeys: ReadonlyMap<string, KeyObject>;
  revokedKeys?: ReadonlySet<string>;
  mode?: EvidenceMode;
  now?: () => Date;
  onEvent?: (event: LifecycleEvent) => void;
}

interface Actioned {
  actor?: string;
}

interface Entry {
  tenant: string;
  capsule: Capsule;
  digest: string;
  state: LifecycleState;
  verifications: VerificationRecord[];
  history: HistoryEntry[];
  aggregateVersion: number;
  supersededBy: number | null;
  revocation: { reason: string; severity: RevokeSeverity; at: string } | null;
}

type Time = Date | string | number;

function deepFreeze<T>(value: T): T {
  if (value !== null && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.values(value).forEach(deepFreeze);
    Object.freeze(value);
  }
  return value;
}

function nonEmpty(value: unknown, what: string): string {
  if (typeof value !== 'string' || value.length === 0) throw new TypeError(`${what} required`);
  return value;
}

function toDate(value: Time): Date {
  const date = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(date.getTime())) throw new TypeError('Invalid time');
  return date;
}

function checkRef(ref: CapsuleRef): void {
  if (!ref || typeof ref !== 'object') throw new TypeError('Capsule ref required');
  nonEmpty(ref.tenant, 'Tenant');
  nonEmpty(ref.capsule_id, 'Capsule id');
  if (!Number.isSafeInteger(ref.version) || ref.version < 1) throw new TypeError('Positive version required');
}

function keyOf(ref: CapsuleRef): string {
  return JSON.stringify([ref.tenant, ref.capsule_id, ref.version]);
}

// Flat attestation payloads have a fixed shape, so sorted-key JSON is the canonical form used by signAttestation.
function attestationBytes(attestation: Attestation): Buffer {
  const { signature: _signature, ...payload } = attestation;
  const sorted = Object.fromEntries(Object.entries(payload).sort(([a], [b]) => (a < b ? -1 : 1)));
  return Buffer.from(JSON.stringify(sorted));
}

function sameKey(a: KeyObject, b: KeyObject): boolean {
  return (a.export({ type: 'spki', format: 'der' }) as Buffer).equals(b.export({ type: 'spki', format: 'der' }) as Buffer);
}

export class LifecycleRegistry {
  #keys: Map<string, KeyObject>;
  #checkerKeys: Map<string, KeyObject>;
  #revokedKeys: Set<string>;
  #mode: EvidenceMode;
  #now: () => Date;
  #onEvent?: (event: LifecycleEvent) => void;
  #entries = new Map<string, Entry>();

  constructor(options: LifecycleOptions) {
    if (!options?.keys || !options.checkerKeys) throw new TypeError('Trusted key registries required');
    const mode = options.mode ?? 'synthetic';
    if (mode !== 'synthetic' && mode !== 'live') throw new TypeError('Invalid evidence mode');
    this.#keys = new Map(options.keys);
    this.#checkerKeys = new Map(options.checkerKeys);
    this.#revokedKeys = new Set(options.revokedKeys ?? []);
    this.#mode = mode;
    this.#now = options.now ?? (() => new Date());
    this.#onEvent = options.onEvent;
  }

  propose(tenant: string, capsule: Capsule, options: Actioned = {}): CapsuleRef {
    nonEmpty(tenant, 'Tenant');
    if (!capsule || typeof capsule !== 'object') throw new TypeError('Capsule required');
    const ref: CapsuleRef = { tenant, capsule_id: capsule.capsule_id, version: capsule.version };
    checkRef(ref);
    if (capsule.scope?.tenant !== tenant || !capsule.scope.collective) throw new Error('Capsule scope does not match tenant');
    if (!verifyCapsule(capsule, this.#keys, this.#revokedKeys)) throw new Error('Invalid or untrusted signature');
    const digest = capsuleDigest(capsule);
    const existing = this.#entries.get(keyOf(ref));
    if (existing) {
      if (existing.digest !== digest) throw new Error('Payload is immutable; submit a new version');
      return ref;
    }
    const entry: Entry = {
      tenant,
      capsule: deepFreeze(structuredClone(capsule)),
      digest,
      state: 'candidate',
      verifications: [],
      history: [],
      aggregateVersion: 0,
      supersededBy: null,
      revocation: null,
    };
    this.#entries.set(keyOf(ref), entry);
    // The author's own claim registers the candidate and nothing more.
    this.#record(entry, null, 'candidate', options.actor ?? capsule.integrity.key_id, 'proposed by author', 'lifecycle.proposed', { digest });
    return ref;
  }

  quarantine(ref: CapsuleRef, reason = 'held for verification', options: Actioned = {}): void {
    const entry = this.#entry(ref);
    this.#move(entry, 'quarantined', options.actor ?? 'system', reason, 'lifecycle.quarantined');
  }

  recordVerification(ref: CapsuleRef, input: VerificationInput): VerificationRecord {
    const entry = this.#entry(ref);
    const record = this.#buildVerification(entry, input);
    if (entry.state !== 'quarantined' && entry.state !== 'tested' && entry.state !== 'published' && entry.state !== 'disputed') {
      throw new Error('Verification not accepted in this state');
    }
    const actor = input.actor ?? record.checker_id;
    entry.verifications.push(record);
    // Failed and inconclusive records are kept as history, but only a qualifying pass can promote.
    this.#record(entry, entry.state, entry.state, actor, `verification ${record.verification_id} ${record.result}`, 'lifecycle.verification_recorded', {
      verification_id: record.verification_id,
      result: record.result,
      evidence_level: record.evidence_level,
      checker_id: record.checker_id,
      qualifying: record.qualifying,
    });
    if (record.qualifying && (entry.state === 'quarantined' || entry.state === 'disputed')) {
      this.#move(entry, 'tested', actor, `passing verification ${record.verification_id}`, 'lifecycle.tested');
    }
    return structuredClone(record);
  }

  publish(ref: CapsuleRef, options: { policy: PublishPolicy } & Actioned): PublishDecision {
    const entry = this.#entry(ref);
    if (!options?.policy || typeof options.policy !== 'object') throw new TypeError('Policy required');
    const policy = options.policy;
    const reasons: string[] = [];
    if (entry.state !== 'tested') reasons.push(`state_${entry.state}`);
    const scope = entry.capsule.scope;
    if (scope.tenant !== entry.tenant || !scope.collective || (policy.collectives && !policy.collectives.includes(scope.collective))) {
      reasons.push('scope_invalid');
    }
    if (this.#expired(entry, this.#now())) reasons.push('validity_expired');
    const sharing = (entry.capsule as unknown as { rights?: { sharing?: unknown } }).rights?.sharing;
    if (sharing !== 'collective' && sharing !== 'tenant') reasons.push('rights_do_not_allow_sharing');
    const passing = entry.verifications.filter(v => v.qualifying);
    if (!passing.some(v => v.evidence_level !== 'self_reported')) reasons.push('no_verification_above_self_reported');
    if (policy.requireHeldout && !passing.some(v => v.heldout)) reasons.push('heldout_verification_required');
    if (policy.requireIndependentOperator && !passing.some(v => v.evidence_level === 'independent_operator')) {
      reasons.push('independent_operator_verification_required');
    }
    if (reasons.length > 0) return { published: false, reasons, state: entry.state };
    this.#move(entry, 'published', options.actor ?? 'system', 'publication gate passed', 'lifecycle.published');
    return { published: true, reasons: [], state: entry.state };
  }

  dispute(ref: CapsuleRef, reason: string, options: Actioned = {}): void {
    const entry = this.#entry(ref);
    this.#move(entry, 'disputed', options.actor ?? 'system', nonEmpty(reason, 'Reason'), 'lifecycle.disputed');
  }

  markStale(ref: CapsuleRef, reason: string, options: Actioned = {}): void {
    const entry = this.#entry(ref);
    this.#move(entry, 'stale', options.actor ?? 'system', nonEmpty(reason, 'Reason'), 'lifecycle.stale');
  }

  revoke(ref: CapsuleRef, input: { reason: string; severity: RevokeSeverity } & Actioned): void {
    const entry = this.#entry(ref);
    const reason = nonEmpty(input?.reason, 'Reason');
    if (input.severity !== 'minor' && input.severity !== 'major' && input.severity !== 'critical') throw new TypeError('Invalid severity');
    assertTransition(entry.state, 'revoked');
    // Set before the event fires so a subscriber that reads the status already sees the revocation.
    entry.revocation = { reason, severity: input.severity, at: this.#now().toISOString() };
    this.#move(entry, 'revoked', input.actor ?? 'system', reason, 'lifecycle.revoked', { severity: input.severity });
  }

  supersede(ref: CapsuleRef, newRef: CapsuleRef, options: Actioned = {}): void {
    const entry = this.#entry(ref);
    checkRef(newRef);
    // A successor in another tenant is indistinguishable from a missing one.
    if (newRef.tenant !== ref.tenant) throw new Error('Capsule not found');
    const next = this.#entry(newRef);
    if (newRef.capsule_id !== ref.capsule_id) throw new Error('Successor must be the same capsule id');
    if (newRef.version <= ref.version) throw new Error('Successor must have a higher version');
    if (next.state !== 'published') throw new Error('Successor must be published');
    assertTransition(entry.state, 'superseded');
    entry.supersededBy = newRef.version;
    this.#move(entry, 'superseded', options.actor ?? 'system', `superseded by version ${newRef.version}`, 'lifecycle.superseded', {
      superseded_by: newRef.version,
    });
  }

  // Soft expiry sweep. Records that are not runnable anyway (candidate, quarantined) are left alone.
  expire(now: Time, tenant?: string): CapsuleRef[] {
    const at = toDate(now);
    const changed: CapsuleRef[] = [];
    for (const entry of [...this.#entries.values()]) {
      if (tenant !== undefined && entry.tenant !== tenant) continue;
      if (!this.#expired(entry, at) || !canTransition(entry.state, 'stale')) continue;
      this.#move(entry, 'stale', 'system', 'validity expired', 'lifecycle.stale', {}, at);
      changed.push({ tenant: entry.tenant, capsule_id: entry.capsule.capsule_id, version: entry.capsule.version });
    }
    return changed;
  }

  status(ref: CapsuleRef, now?: Time): LifecycleStatus | undefined {
    checkRef(ref);
    const entry = this.#entries.get(keyOf(ref));
    return entry ? this.#view(entry, now === undefined ? this.#now() : toDate(now)) : undefined;
  }

  // Pre-execution check; callers pass the digest they intend to run so a swapped payload is refused.
  isRunnable(ref: CapsuleRef, now: Time = this.#now(), expectedDigest?: string): RunnableDecision {
    checkRef(ref);
    const entry = this.#entries.get(keyOf(ref));
    if (!entry) return { runnable: false, reason: 'not_found' };
    if (expectedDigest !== undefined && expectedDigest !== entry.digest) return { runnable: false, reason: 'digest_mismatch' };
    const reason = this.#blocked(entry, toDate(now));
    return { runnable: reason === null, reason };
  }

  list(tenant: string, options: { state?: LifecycleState } = {}): LifecycleStatus[] {
    nonEmpty(tenant, 'Tenant');
    if (options.state !== undefined && !LIFECYCLE_STATES.includes(options.state)) throw new TypeError('Invalid state');
    const now = this.#now();
    return [...this.#entries.values()]
      .filter(entry => entry.tenant === tenant && (options.state === undefined || entry.state === options.state))
      .sort((a, b) => (a.capsule.capsule_id === b.capsule.capsule_id ? a.capsule.version - b.capsule.version : a.capsule.capsule_id < b.capsule.capsule_id ? -1 : 1))
      .map(entry => this.#view(entry, now));
  }

  #entry(ref: CapsuleRef): Entry {
    checkRef(ref);
    // The key includes the tenant, so another tenant's record is simply absent.
    const entry = this.#entries.get(keyOf(ref));
    if (!entry) throw new Error('Capsule not found');
    return entry;
  }

  #expired(entry: Entry, at: Date): boolean {
    const expiry = Date.parse(entry.capsule.validity?.expires_at);
    return !Number.isFinite(expiry) || expiry <= at.getTime();
  }

  #blocked(entry: Entry, at: Date): string | null {
    if (entry.state !== 'published') {
      const last = entry.history[entry.history.length - 1]?.reason;
      return entry.state === 'candidate' || entry.state === 'quarantined' || entry.state === 'tested'
        ? `not_published: ${entry.state}`
        : `${entry.state}: ${last}`;
    }
    return this.#expired(entry, at) ? 'expired' : null;
  }

  #view(entry: Entry, at: Date): LifecycleStatus {
    const passing = entry.verifications.filter(v => v.result === 'passed');
    const qualifying = entry.verifications.filter(v => v.qualifying);
    const blockedReason = this.#blocked(entry, at);
    return structuredClone({
      state: entry.state,
      version: entry.capsule.version,
      digest: entry.digest,
      evidence: {
        self_reported: passing.filter(v => v.evidence_level === 'self_reported').length,
        reproduced: qualifying.filter(v => v.evidence_level !== 'self_reported').length,
        heldout: qualifying.filter(v => v.heldout).length,
        independent_operator: qualifying.filter(v => v.evidence_level === 'independent_operator').length,
      },
      verifications: entry.verifications,
      history: entry.history,
      canExecute: blockedReason === null,
      blockedReason,
      superseded_by: entry.supersededBy,
      revocation: entry.revocation,
    });
  }

  #buildVerification(entry: Entry, input: VerificationInput): VerificationRecord {
    if (!input || typeof input !== 'object' || !input.attestation) throw new TypeError('Attestation required');
    const { attestation } = input;
    const checkerId = nonEmpty(input.checkerId, 'Checker id');
    if (!EVIDENCE_LEVELS.includes(input.evidenceLevel)) throw new TypeError('Invalid evidence level');
    if (typeof input.heldout !== 'boolean' || typeof input.sameOperator !== 'boolean') throw new TypeError('heldout and sameOperator must be booleans');
    if (!Number.isSafeInteger(input.casesPassed) || !Number.isSafeInteger(input.casesTotal) || input.casesPassed < 0 || input.casesPassed > input.casesTotal) {
      throw new TypeError('Invalid case counts');
    }
    const manifest = input.manifest;
    if (!manifest || typeof manifest !== 'object' || Array.isArray(manifest) || Object.getPrototypeOf(manifest) !== Object.prototype) {
      throw new TypeError('Manifest must be a plain object');
    }
    if (input.evidenceLevel === 'independent_operator' && input.sameOperator) throw new Error('Same-operator evidence is not independent');
    if (input.heldout && (input.evidenceLevel === 'self_reported' || input.evidenceLevel === 'reproduced')) throw new Error('Evidence level lower than held-out flag');
    if (input.evidenceLevel === 'heldout' && !input.heldout) throw new Error('Held-out level requires held-out flag');
    if (attestation.capsule_digest !== entry.digest) throw new Error('Attestation does not match capsule');
    if (attestation.checker_id !== checkerId || attestation.cases_passed !== input.casesPassed || attestation.cases_total !== input.casesTotal) {
      throw new Error('Attestation does not match record');
    }
    const checkerKey = this.#checkerKeys.get(checkerId);
    if (!checkerKey || this.#revokedKeys.has(checkerId)) throw new Error('Untrusted checker');
    let signed = false;
    try {
      signed = verify(null, attestationBytes(attestation), checkerKey, Buffer.from(attestation.signature, 'base64'));
    } catch {
      signed = false;
    }
    if (!signed) throw new Error('Attestation signature invalid');
    if (entry.verifications.some(v => v.attestation.signature === attestation.signature)) throw new Error('Verification already recorded');

    const author = this.#keys.get(entry.capsule.integrity.key_id);
    const authorSelf = checkerId === entry.capsule.integrity.key_id || (author !== undefined && sameKey(author, checkerKey));
    let result: VerificationResult;
    if (input.casesTotal < 1 || attestation.evidence_mode !== this.#mode) result = 'inconclusive';
    else result = input.casesPassed === input.casesTotal ? 'passed' : 'failed';
    return deepFreeze({
      verification_id: randomUUID(),
      recorded_at: this.#now().toISOString(),
      capsule_digest: entry.digest,
      attestation: structuredClone(attestation),
      // An author cannot raise its own evidence level.
      evidence_level: authorSelf ? 'self_reported' : input.evidenceLevel,
      checker_id: checkerId,
      cases_passed: input.casesPassed,
      cases_total: input.casesTotal,
      heldout: authorSelf ? false : input.heldout,
      same_operator: input.sameOperator,
      manifest: structuredClone(manifest),
      result,
      author_self_attested: authorSelf,
      qualifying: result === 'passed' && !authorSelf,
    });
  }

  #move(entry: Entry, to: LifecycleState, actor: string, reason: string, type: LifecycleEventType, extra: Record<string, unknown> = {}, at?: Date): void {
    assertTransition(entry.state, to);
    const from = entry.state;
    entry.state = to;
    this.#record(entry, from, to, actor, reason, type, extra, at);
  }

  #record(entry: Entry, from: LifecycleState | null, to: LifecycleState, actor: string, reason: string, type: LifecycleEventType, extra: Record<string, unknown> = {}, at: Date = this.#now()): void {
    const occurred = at.toISOString();
    entry.history.push(deepFreeze({ at: occurred, from, to, actor, reason }));
    entry.aggregateVersion += 1;
    const event: LifecycleEvent = {
      event_id: randomUUID(),
      type,
      tenant_id: entry.tenant,
      aggregate_id: `${entry.capsule.capsule_id}@${entry.capsule.version}`,
      aggregate_version: entry.aggregateVersion,
      occurred_at: occurred,
      payload: { from, to, actor, reason, digest: entry.digest, ...extra },
    };
    deepFreeze(event);
    try {
      this.#onEvent?.(event);
    } catch {
      // A failing subscriber must not undo or block an already committed lifecycle change.
    }
  }
}
