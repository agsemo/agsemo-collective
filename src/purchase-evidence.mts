import {createHash} from 'node:crypto';
import {normalizeJobAttribution,type JobAttribution,type PurchaseOperation} from './purchase.mts';

// Each category is reported by name only, so a refusal never echoes the matched value
const SECRET_PATTERNS:ReadonlyArray<readonly [category:string,pattern:RegExp]>=[
 ['telegraph_api_key',/(?:anjoman|tgk)_[A-Za-z0-9_-]+/i],
 ['bearer_token',/\bbearer\s+[A-Za-z0-9._~+\/-]+=*/i],
 ['private_key',/-----BEGIN (?:[A-Z0-9]+ )*PRIVATE KEY-----/],
 ['hex_64_secret',/0[xX][0-9a-fA-F]{64}(?![0-9a-fA-F])/],
 ['email_address',/[A-Za-z0-9._%+-]+@[A-Za-z0-9-]+(?:\.[A-Za-z0-9-]+)*\.[A-Za-z]{2,}/],
 ['wallet_address',/0[xX][0-9a-fA-F]{40}(?![0-9a-fA-F])/],
];
const NETWORK_LABEL=/^[A-Za-z0-9 ._-]{1,64}$/;

export interface PurchaseEvidence {
 schema_version:1;
 operation_id:string;
 job_id:string|null;
 state:PurchaseOperation['state'];
 request_hash:string;
 cap_micro_usdc:number;
 created_at:string;
 http_status:number|null;
 response_status:string|null;
 reported_cost_usd:number|null;
 cost_known:boolean;
 settlement:'unverified';
 network_label:string|null;
 network_label_source:'operator_supplied'|null;
 answer:string|null;
 answer_sha256:string|null;
 provider_attribution?:JobAttribution;
 limitations:string[];
}

// Throws if the text matches a secret-like category; the message names only the category
export function assertNoSecrets(text:string):void {
 for(const [category,pattern] of SECRET_PATTERNS) {
  if(pattern.test(text))throw new Error(`Refusing to export: value matches secret category ${category}`);
 }
}

// Builds evidence from an allowlist of fields only; unknown journal or provider fields never reach the output
export function buildPurchaseEvidence(operation:PurchaseOperation,options:{networkLabel?:string}={}):PurchaseEvidence {
 const {networkLabel}=options;
 if(networkLabel!==undefined&&!NETWORK_LABEL.test(networkLabel))throw Error('Invalid network label: use 1 to 64 letters, digits, spaces, dots, underscores or hyphens');
 const response=operation.response;
 const answer=typeof response?.answer==='string'?response.answer:null;
 const reportedCost=typeof response?.costUsd==='number'&&Number.isFinite(response.costUsd)?response.costUsd:null;
 const attribution=normalizeJobAttribution(response?.attribution);
 if(answer!==null)assertNoSecrets(answer);
 const evidence:PurchaseEvidence={
  schema_version:1,
  operation_id:operation.id,
  job_id:operation.jobId??null,
  state:operation.state,
  request_hash:operation.requestHash,
  cap_micro_usdc:operation.reserved,
  created_at:operation.created_at,
  http_status:operation.http_status??null,
  response_status:response?.status??null,
  reported_cost_usd:reportedCost,
  cost_known:reportedCost!==null,
  settlement:'unverified',
  network_label:networkLabel??null,
  network_label_source:networkLabel===undefined?null:'operator_supplied',
  answer,
  answer_sha256:answer===null?null:createHash('sha256').update(answer,'utf8').digest('hex'),
  ...(attribution?{provider_attribution:attribution}:{}),
  limitations:[
   'Derived from a local purchase journal entry, not a provider receipt.',
   'Does not prove that settlement occurred; settlement is unverified.',
   'Does not prove that the answer was used or executed.',
   'cap_micro_usdc is the reserved budget cap, not an observed cost.',
   'reported_cost_usd is the provider-reported value; null means unknown, not zero.',
   ...(attribution?['Provider attribution fields are reported identifiers only; they do not prove provider identity or settlement.']:[]),
  ],
 };
 // Exact 32-byte receipt hashes are allowed only after the receipt_hash field validator accepted them.
 const secretScanEvidence=evidence.provider_attribution?{
  ...evidence,provider_attribution:{...evidence.provider_attribution,reported_receipt_ids:null},
 }:evidence;
 assertNoSecrets(JSON.stringify(secretScanEvidence));
 return evidence;
}
