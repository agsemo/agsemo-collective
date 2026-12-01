import { createHash } from 'node:crypto';

const hash = (v) => createHash('sha256').update(JSON.stringify(v)).digest('hex');

export function publicRequest(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) throw new TypeError('public payload must be an object');
  const allowed = new Set(['intent', 'question', 'contract_version']);
  for (const key of Object.keys(payload)) if (!allowed.has(key)) throw new Error(`field not approved for public release: ${key}`);
  if (typeof payload.intent !== 'string' || typeof payload.question !== 'string' || typeof payload.contract_version !== 'string') throw new Error('incomplete public request');
  return Object.freeze({ ...payload, requestHash: hash(payload) });
}

export async function discover({ baseUrl, fetchImpl = fetch, expectedIntent, timeoutMs = 5000 }) {
  const base = new URL(baseUrl);
  if (base.protocol !== 'https:' || base.username || base.password) throw new Error('discovery requires credential-free HTTPS');
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    const response = await fetchImpl(new URL('/engine/v1/intents', base), { signal: controller.signal, headers: { accept: 'application/json' } });
    if (!response.ok) throw new Error(`discovery failed: HTTP ${response.status}`);
    const body = await response.json();
    const intents = Array.isArray(body) ? body : body.intents;
    if (!Array.isArray(intents)) throw new Error('unrecognized discovery response');
    const found = intents.find(item => item?.intent_name === expectedIntent && item.canonical === true);
    if (!found || !(found.miner_count > 0)) throw new Error('canonical intent or provider availability unverified');
    const detailResponse = await fetchImpl(new URL('/engine/v1/intents/' + encodeURIComponent(expectedIntent), base), {signal: controller.signal});
    if (!detailResponse.ok) throw new Error('intent schema discovery failed');
    const detail = await detailResponse.json();
    if (!detail.request?.params || !detail.response?.fields || !(detail.miner_count > 0)) throw new Error('intent schema unverified');
    return Object.freeze({ intent: expectedIntent, schema: detail.request, response: detail.response, snapshotHash: hash({found, detail}), fetchedAt: new Date().toISOString() });
  } finally { clearTimeout(timer); }
}

export function prepare(request, discovery, { maxUnits, approvedIntent, maxRequestBytes = 8192 } = {}) {
  if (!discovery?.snapshotHash || request.intent !== approvedIntent || discovery.intent !== approvedIntent) throw new Error('preflight failed: intent or discovery snapshot mismatch');
  if (!Number.isSafeInteger(maxUnits) || maxUnits < 0) throw new Error('explicit integer budget required');
  const body = JSON.stringify(request);
  if (Buffer.byteLength(body) > maxRequestBytes) throw new Error('request too large');
  return Object.freeze({ body, requestHash: hash(request), discoveryHash: discovery.snapshotHash, maxUnits });
}

export class BudgetLedger {
  #balance;
  #ops = new Map();
  constructor(units) { if (!Number.isSafeInteger(units) || units < 0) throw new TypeError('integer budget required'); this.#balance = units; }
  reserve(id, units) {
    if (!id || !Number.isSafeInteger(units) || units < 0) throw new TypeError('invalid reservation');
    const prior = this.#ops.get(id);
    if (prior) { if (prior.units !== units) throw new Error('idempotency key conflict'); return { ...prior }; }
    if (units > this.#balance) throw new Error('budget exceeded');
    this.#balance -= units;
    const op = { id, units, state: 'reserved' }; this.#ops.set(id, op); return { ...op };
  }
  markAttempted(id) { const op = this.#required(id); if (op.state !== 'reserved') throw new Error('operation is not reserved'); op.state = 'unknown'; return { ...op }; }
  settle(id, actualUnits) { const op = this.#required(id); if (op.state !== 'unknown') throw new Error('operation is not awaiting reconciliation'); if (!Number.isSafeInteger(actualUnits) || actualUnits < 0 || actualUnits > op.units) throw new Error('invalid settlement'); this.#balance += op.units - actualUnits; op.state = 'settled'; op.actualUnits = actualUnits; return { ...op }; }
  reconcile(id, receipt) { if (!receipt) return { ...this.#required(id) }; return this.settle(id, receipt.units); }
  get balance() { return this.#balance; }
  #required(id) { const op = this.#ops.get(id); if (!op) throw new Error('unknown operation'); return op; }
}
