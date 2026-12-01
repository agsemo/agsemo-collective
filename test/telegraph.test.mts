import type {JsonFetch} from '../src/wire.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import { publicRequest, discover, prepare, BudgetLedger } from '../src/telegraph.mts';

test('public release rejects private/unapproved fields', () => {
  assert.throws(() => publicRequest({ intent: 'X', question: 'q', contract_version: '1', trace: 'secret' }), /not approved/);
  assert.equal(publicRequest({ intent: 'X', question: 'q', contract_version: '1' }).requestHash.length, 64);
});
test('discovery and preflight fail closed, then bind request to snapshot', async () => {
  const fetchImpl:JsonFetch = async url => ({ ok: true, status:200, json: async () => new URL(url).pathname.endsWith('/Q') ? {request:{params:[]},response:{fields:[]},miner_count:1} : { intents: [{ intent_name: 'Q', canonical:true, miner_count: 1 }] } });
  const d = await discover({ baseUrl: 'https://example.test', expectedIntent: 'Q', fetchImpl });
  const req = publicRequest({ intent: 'Q', question: 'public question', contract_version: '1' });
  assert.equal(prepare(req, d, { maxUnits: 10, approvedIntent: 'Q' }).maxUnits, 10);
  await assert.rejects(discover({ baseUrl: 'http://example.test', expectedIntent: 'Q', fetchImpl }));
  await assert.rejects(discover({ baseUrl: 'https://example.test', expectedIntent: 'Q', fetchImpl: async () => ({ ok: true, status:200, json: async () => ({ intents: [{ name: 'Q', schema: {}, miner_count: 0 }] }) }) }));
  assert.throws(() => prepare(req, d, { maxUnits: 10 }), /preflight/);
});
test('budget operations are idempotent and preserve unknown after lost reply', () => {
  const ledger = new BudgetLedger(50);
  assert.equal(ledger.reserve('op-1', 20).state, 'reserved');
  assert.equal(ledger.reserve('op-1', 20).state, 'reserved');
  ledger.markAttempted('op-1');
  assert.equal(ledger.reconcile('op-1', null).state, 'unknown');
  assert.equal(ledger.balance, 30);
  assert.equal(ledger.reconcile('op-1', { units: 7 }).state, 'settled');
  assert.equal(ledger.balance, 43);
});
