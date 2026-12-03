import { createHash } from 'node:crypto';
import { verifyEvidence } from './evidence.mts';
import { parseFlatProcedure } from './flat-procedure.mts';
import { parseProposal } from './proposal.mts';
import { normalizeJobAttribution } from './purchase.mts';

export type EvidenceDocumentKind = 'plain-transfer' | 'autonomous-report' | 'console-bundle' | 'autonomous-bundle' | 'unknown';
export type CheckStatus = 'valid' | 'invalid' | 'not-applicable';
export interface EvidenceVerification {
  schema: { status: CheckStatus; kind: EvidenceDocumentKind; reason: string | null };
  integrity: { status: CheckStatus; valid: boolean | null; reason: string | null };
  domain: { status: 'verified' | 'failed' | 'recorded' | 'not-applicable'; outcome: string | null; checks: string[]; reason: string | null };
  gateClaims: { status: 'recorded-only' | 'not-applicable'; freshlyRecomputed: false; checks: Record<string, boolean | null> };
  verificationScope: 'schema-integrity-and-bindings';
  identityTrust: 'embedded-only';
  purchaseBindings: {
    status: 'verified' | 'invalid' | 'unavailable';
    checks: { operation: boolean | null; job: boolean | null; request: boolean | null; answer: boolean | null; procedure: boolean | null };
    reason: string | null;
  };
  payment: { status: 'unknown'; settlement: 'unverified'; reportedCostUsd: number | null };
  executionAuthorization: 'not-authorized';
  status: 'verified' | 'invalid' | 'not-applicable';
}

type Rec = Record<string, unknown>;
const isRec = (value: unknown): value is Rec => value !== null && typeof value === 'object' && !Array.isArray(value);
const SHA256 = /^[a-f0-9]{64}$/;
const MAX_DOCUMENT_NODES = 100_000;
const MAX_DOCUMENT_DEPTH = 64;
const MAX_DOCUMENT_TEXT_BYTES = 5 * 1024 * 1024;
const own = (o: Rec, key: string): boolean => Object.hasOwn(o, key);
const exactKeys = (o: Rec, keys: readonly string[]): boolean => Object.keys(o).every(key => keys.includes(key));
const canonical = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (isRec(value)) return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
};
const sha256 = (text: string): string => createHash('sha256').update(text, 'utf8').digest('hex');

function documentShapeError(root: unknown): string | null {
  const pending: Array<{ value: unknown; depth: number }> = [{ value: root, depth: 0 }];
  const seen = new WeakSet<object>();
  let nodes = 0;
  let textBytes = 0;
  while (pending.length) {
    const item = pending.pop()!;
    if (++nodes > MAX_DOCUMENT_NODES) return `Evidence document exceeds ${MAX_DOCUMENT_NODES} values`;
    if (item.depth > MAX_DOCUMENT_DEPTH) return `Evidence document exceeds nesting depth ${MAX_DOCUMENT_DEPTH}`;
    const value = item.value;
    if (typeof value === 'string') {
      textBytes += Buffer.byteLength(value, 'utf8');
      if (textBytes > MAX_DOCUMENT_TEXT_BYTES) return `Evidence document exceeds ${MAX_DOCUMENT_TEXT_BYTES} text bytes`;
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value)) return 'Evidence document contains a non-finite number';
    } else if (value === null || typeof value === 'boolean') {
      continue;
    } else if (typeof value === 'object') {
      if (seen.has(value)) return 'Evidence document contains a cycle or repeated object reference';
      seen.add(value);
      if (!Array.isArray(value) && Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return 'Evidence document must contain plain JSON objects';
      for (const [key, child] of Object.entries(value)) {
        textBytes += Buffer.byteLength(key, 'utf8');
        if (textBytes > MAX_DOCUMENT_TEXT_BYTES) return `Evidence document exceeds ${MAX_DOCUMENT_TEXT_BYTES} text bytes`;
        pending.push({ value: child, depth: item.depth + 1 });
      }
    } else return 'Evidence document contains a non-JSON value';
  }
  return null;
}

const reportKeys = [
  'schema_version', 'operation_id', 'request_sha256', 'job_id', 'purchase_state', 'http_status', 'decision', 'outcome',
  'failure', 'answer_sha256', 'reported_cost_usd', 'settlement', 'purchase_attempts', 'used_purchased_content',
  'transfer', 'local_exploration', 'labels', 'events',
];
const purchaseKeys = [
  'schema_version', 'operation_id', 'job_id', 'state', 'request_hash', 'cap_micro_usdc', 'created_at', 'http_status',
  'response_status', 'reported_cost_usd', 'cost_known', 'settlement', 'network_label', 'network_label_source',
  'answer', 'answer_sha256', 'limitations',
  'provider_attribution',
];
const reportOutcomes = ['not_purchased', 'delivery_unresolved', 'purchased_procedure_rejected', 'purchased_procedure_used'];
const reportFieldsValid = (v: Rec): boolean => v.schema_version === 1 && exactKeys(v, reportKeys)
  && typeof v.operation_id === 'string' && v.operation_id.length > 0
  && typeof v.request_sha256 === 'string' && SHA256.test(v.request_sha256)
  && (v.job_id === null || typeof v.job_id === 'string')
  && (v.purchase_state === null || ['unknown', 'running', 'delivered'].includes(String(v.purchase_state)))
  && (v.http_status === null || (Number.isInteger(v.http_status) && Number(v.http_status) >= 100 && Number(v.http_status) <= 599))
  && isRec(v.decision) && ['buy', 'abstain', 'reuse', 'explore'].includes(String(v.decision.action))
  && reportOutcomes.includes(String(v.outcome))
  && (v.failure === null || isRec(v.failure))
  && (v.answer_sha256 === null || (typeof v.answer_sha256 === 'string' && SHA256.test(v.answer_sha256)))
  && (v.reported_cost_usd === null || (typeof v.reported_cost_usd === 'number' && Number.isFinite(v.reported_cost_usd) && v.reported_cost_usd >= 0))
  && v.settlement === 'unverified' && (v.purchase_attempts === 0 || v.purchase_attempts === 1)
  && typeof v.used_purchased_content === 'boolean'
  && (v.transfer === null || isRec(v.transfer))
  && (v.local_exploration === null || isRec(v.local_exploration))
  && Array.isArray(v.labels) && v.labels.every(x => typeof x === 'string')
  && Array.isArray(v.events) && v.events.every(isRec);

function empty(kind: EvidenceDocumentKind, reason: string | null = null): EvidenceVerification {
  return {
    schema: { status: kind === 'unknown' ? 'invalid' : 'valid', kind, reason },
    integrity: { status: 'not-applicable', valid: null, reason: null },
    domain: { status: 'not-applicable', outcome: null, checks: [], reason: null },
    gateClaims: { status: 'not-applicable', freshlyRecomputed: false, checks: {} },
    verificationScope: 'schema-integrity-and-bindings',
    identityTrust: 'embedded-only',
    purchaseBindings: { status: 'unavailable', checks: { operation: null, job: null, request: null, answer: null, procedure: null }, reason: 'Purchase evidence is not attached' },
    payment: { status: 'unknown', settlement: 'unverified', reportedCostUsd: null },
    executionAuthorization: 'not-authorized',
    status: kind === 'unknown' ? 'invalid' : 'not-applicable',
  };
}

function bindPurchase(report: Rec, purchase: unknown, directTransfer?: Rec): EvidenceVerification['purchaseBindings'] {
  const checks = { operation: false as boolean | null, job: false as boolean | null, request: false as boolean | null, answer: false as boolean | null, procedure: false as boolean | null };
  if (!isRec(purchase)) return { status: 'invalid', checks, reason: 'Attached purchase evidence is not an object' };
  const attributionValid = !own(purchase, 'provider_attribution') || (() => {
    const normalized = normalizeJobAttribution(purchase.provider_attribution);
    return normalized !== undefined && canonical(normalized) === canonical(purchase.provider_attribution);
  })();
  const validShape = exactKeys(purchase, purchaseKeys) && attributionValid && purchase.schema_version === 1
    && typeof purchase.operation_id === 'string' && (purchase.job_id === null || typeof purchase.job_id === 'string')
    && ['unknown', 'running', 'delivered'].includes(String(purchase.state))
    && typeof purchase.request_hash === 'string' && SHA256.test(purchase.request_hash)
    && Number.isSafeInteger(purchase.cap_micro_usdc) && Number(purchase.cap_micro_usdc) >= 0
    && typeof purchase.created_at === 'string'
    && (purchase.http_status === null || Number.isInteger(purchase.http_status))
    && (purchase.response_status === null || typeof purchase.response_status === 'string')
    && (purchase.reported_cost_usd === null || (typeof purchase.reported_cost_usd === 'number' && Number.isFinite(purchase.reported_cost_usd) && purchase.reported_cost_usd >= 0))
    && typeof purchase.cost_known === 'boolean' && purchase.cost_known === (purchase.reported_cost_usd !== null)
    && purchase.settlement === 'unverified'
    && (purchase.network_label === null || typeof purchase.network_label === 'string')
    && (purchase.network_label_source === null || purchase.network_label_source === 'operator_supplied')
    && (purchase.answer === null || typeof purchase.answer === 'string')
    && (purchase.answer_sha256 === null || (typeof purchase.answer_sha256 === 'string' && SHA256.test(purchase.answer_sha256)))
    && Array.isArray(purchase.limitations) && purchase.limitations.every(x => typeof x === 'string');
  if (!validShape) return { status: 'invalid', checks, reason: 'Attached purchase evidence has an invalid schema' };
  const transfer = directTransfer ?? (isRec(report.transfer) ? report.transfer : undefined);
  const provider = transfer && isRec(transfer.provider_evidence) ? transfer.provider_evidence : {};
  checks.operation = purchase.operation_id === (directTransfer ? provider.operation_id : report.operation_id);
  checks.job = purchase.job_id === (directTransfer ? provider.job_id : report.job_id);
  checks.request = purchase.request_hash === (directTransfer ? provider.request_hash : report.request_sha256);
  const answer = purchase.answer;
  checks.answer = typeof answer === 'string' && purchase.answer_sha256 === sha256(answer)
    && (directTransfer ? true : report.answer_sha256 === purchase.answer_sha256);
  if (checks.answer && typeof answer === 'string' && transfer) {
    try {
      const parsed = /^\s*(?:\{|```(?:json)?\s*\n)/i.test(answer) ? parseProposal(answer) : parseFlatProcedure(answer);
      const capsule = transfer.capsule;
      checks.procedure = isRec(capsule) && canonical(parsed) === canonical(capsule.procedure);
      checks.operation = checks.operation && provider.operation_id === purchase.operation_id;
      checks.job = checks.job && provider.job_id === purchase.job_id;
      checks.request = checks.request && provider.request_hash === purchase.request_hash;
    } catch { checks.procedure = false; }
  } else checks.procedure = false;
  const ok = Object.values(checks).every(value => value === true);
  return { status: ok ? 'verified' : 'invalid', checks, reason: ok ? null : 'Purchase evidence does not bind to the report, answer, and exact parsed procedure' };
}

export function verifyEvidenceDocument(document: unknown): EvidenceVerification {
  const shapeError = documentShapeError(document);
  if (shapeError) return { ...empty('unknown', shapeError), status: 'invalid' };
  let kind: EvidenceDocumentKind = 'unknown';
  let source: unknown = document;
  let purchase: unknown;
  if (isRec(document) && own(document, 'bundle_format')) {
    if (document.bundle_format === 'agsemo-console-evidence/1') kind = 'console-bundle';
    else if (document.bundle_format === 'agsemo-autonomous-evidence/1') kind = 'autonomous-bundle';
    else return empty('unknown', 'Unknown bundle_format');
    const allowed = kind === 'console-bundle'
      ? ['bundle_format', 'exported_at', 'is_sample_fixture', 'is_imported_report', 'source_report', 'purchase_evidence', 'source_hashes', 'labels', 'limitations', 'report']
      : ['bundle_format', 'source_report', 'purchase_evidence'];
    if (!exactKeys(document, allowed) || !own(document, 'source_report')) return { ...empty(kind, 'Bundle schema is invalid'), schema: { status: 'invalid', kind, reason: 'Bundle schema is invalid' }, status: 'invalid' };
    source = document.source_report;
    purchase = document.purchase_evidence;
  }
  if (!isRec(source)) return { ...empty(kind, 'Evidence document must be an object'), schema: { status: 'invalid', kind, reason: 'Evidence document must be an object' }, status: 'invalid' };
  if (kind === 'unknown') kind = own(source, 'schema_version') ? 'autonomous-report' : 'plain-transfer';

  if (kind === 'console-bundle' && isRec(source) && !own(source, 'schema_version')) {
    const legacy = verifyEvidence(source);
    const result = empty(kind);
    result.schema = { status: legacy.valid ? 'valid' : 'invalid', kind, reason: legacy.reason };
    result.integrity = { status: legacy.valid ? 'valid' : 'invalid', valid: legacy.valid, reason: legacy.reason };
    const checks = isRec(source.checks) ? source.checks : {};
    const gateNames = ['transfer', 'incompatible', 'malicious', 'revoked'];
    result.gateClaims = { status: 'recorded-only', freshlyRecomputed: false, checks: Object.fromEntries(gateNames.map(key => [key, typeof checks[key] === 'boolean' ? checks[key] as boolean : null])) };
    result.domain = { status: legacy.valid ? 'recorded' : 'failed', outcome: 'synthetic-transfer', checks: gateNames, reason: legacy.valid ? 'Gate outcomes are recorded claims and were not recomputed' : 'Signed evidence failed integrity verification' };
    if (purchase !== undefined) result.purchaseBindings = bindPurchase({}, purchase, source);
    result.status = result.domain.status === 'failed' || result.purchaseBindings.status === 'invalid'
      ? 'invalid'
      : result.purchaseBindings.status === 'verified' ? 'verified' : 'not-applicable';
    return result;
  }

  if (kind === 'autonomous-report' || kind === 'console-bundle' || kind === 'autonomous-bundle') {
    if (!reportFieldsValid(source)) return { ...empty(kind, 'AutonomousReport schema is invalid'), schema: { status: 'invalid', kind, reason: 'AutonomousReport schema is invalid' }, status: 'invalid' };
    const result = empty(kind);
    result.schema = { status: 'valid', kind, reason: null };
    result.domain.outcome = String(source.outcome);
    result.payment.reportedCostUsd = typeof source.reported_cost_usd === 'number' ? source.reported_cost_usd : null;
    if (purchase !== undefined) result.purchaseBindings = bindPurchase(source, purchase);
    if (source.outcome !== 'purchased_procedure_used') {
      result.domain.reason = 'This outcome does not establish a used purchased procedure';
      result.status = result.purchaseBindings.status === 'invalid' ? 'invalid' : 'not-applicable';
      return result;
    }
    const transfer = source.transfer;
    const transferResult = verifyEvidence(transfer);
    result.integrity = { status: transferResult.valid ? 'valid' : 'invalid', valid: transferResult.valid, reason: transferResult.reason };
    const checks = isRec(transfer) && isRec(transfer.checks) ? transfer.checks : {};
    const gateNames = ['transfer', 'incompatible', 'malicious', 'revoked'];
    result.gateClaims = { status: 'recorded-only', freshlyRecomputed: false, checks: Object.fromEntries(gateNames.map(key => [key, typeof checks[key] === 'boolean' ? checks[key] as boolean : null])) };
    const provider = isRec(transfer) && isRec(transfer.provider_evidence) ? transfer.provider_evidence : {};
    const bindingsToReport = provider.operation_id === source.operation_id && provider.job_id === source.job_id
      && provider.request_hash === source.request_sha256;
    const structurallyConsistent = (source.decision as Rec).action === 'buy' && typeof source.job_id === 'string' && source.job_id.length > 0
      && source.used_purchased_content === true && source.purchase_state === 'delivered'
      && source.purchase_attempts === 1 && source.failure === null && source.answer_sha256 !== null && isRec(transfer) && bindingsToReport;
    result.domain.checks = ['outcome', 'buy_decision', 'job_binding', 'used_purchased_content', 'delivered_state', 'single_purchase_attempt', 'failure_absent', 'provider_bindings'];
    result.domain.status = transferResult.valid && structurallyConsistent ? 'recorded' : 'failed';
    result.domain.reason = result.domain.status === 'recorded' ? 'Report structure and signed transfer integrity were checked; gate outcomes remain recorded claims and were not recomputed' : 'Purchased-use outcome failed integrity or consistency checks';
    if (purchase === undefined) result.purchaseBindings = { ...result.purchaseBindings, reason: 'No purchase evidence attached; answer and job bindings are unavailable' };
    result.status = result.domain.status === 'failed' || result.purchaseBindings.status === 'invalid'
      ? 'invalid'
      : result.purchaseBindings.status === 'verified' ? 'verified' : 'not-applicable';
    return result;
  }

  const legacy = verifyEvidence(source);
  const result = empty('plain-transfer');
  result.schema = { status: legacy.valid ? 'valid' : 'invalid', kind: 'plain-transfer', reason: legacy.reason };
  result.integrity = { status: legacy.valid ? 'valid' : 'invalid', valid: legacy.valid, reason: legacy.reason };
  const checks = isRec(source.checks) ? source.checks : {};
  const gateNames = ['transfer', 'incompatible', 'malicious', 'revoked'];
  result.gateClaims = { status: 'recorded-only', freshlyRecomputed: false, checks: Object.fromEntries(gateNames.map(key => [key, typeof checks[key] === 'boolean' ? checks[key] as boolean : null])) };
  result.domain = { status: legacy.valid ? 'recorded' : 'failed', outcome: 'synthetic-transfer', checks: gateNames, reason: legacy.valid ? 'Gate outcomes are recorded claims and were not recomputed' : 'Signed evidence failed integrity verification' };
  result.status = result.domain.status === 'recorded' ? 'verified' : 'invalid';
  return result;
}
