import test from 'node:test';
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {verifyEvidenceDocument} from '../src/evidence-dispatch.mts';
import {verifyEvidence} from '../src/evidence.mts';
import {buildPurchaseEvidence} from '../src/purchase-evidence.mts';
import {normalizeJobResponse} from '../src/purchase.mts';

const script=fileURLToPath(new URL('../scripts/verify-evidence.mts',import.meta.url));
const examplePath=fileURLToPath(new URL('../examples/telegraph-purchased-run.json',import.meta.url));
const clone=<T,>(value:T):T=>structuredClone(value);

async function purchasedRun():Promise<Record<string,any>> {
 return JSON.parse(await readFile(examplePath,'utf8')) as Record<string,any>;
}

async function exportedPurchase():Promise<Record<string,any>> {
 return JSON.parse(await readFile(new URL('../examples/telegraph-purchase.json',import.meta.url),'utf8')) as Record<string,any>;
}

function runCli(file:string):{output:string;exitCode:number|null;errorCode?:string} {
 const child=spawnSync(process.execPath,[script,file],{encoding:'utf8',timeout:15000});
 return {output:child.stdout,exitCode:child.status,errorCode:(child.error as NodeJS.ErrnoException|undefined)?.code};
}

test('committed purchased-run verifies as signed transfer, but never authorizes replay or execution',async()=>{
 const report=await purchasedRun();
 const result=verifyEvidenceDocument({bundle_format:'agsemo-autonomous-evidence/1',source_report:report,purchase_evidence:await exportedPurchase()});
 assert.equal(result.status,'verified');
 assert.equal(result.domain.status,'recorded');
 assert.equal(result.gateClaims.status,'recorded-only');
 assert.equal(result.gateClaims.freshlyRecomputed,false);
 assert.deepEqual(result.gateClaims.checks,{transfer:true,incompatible:true,malicious:true,revoked:true});
 assert.equal(result.identityTrust,'embedded-only');
 assert.equal(result.executionAuthorization,'not-authorized');
 assert.equal(result.payment.settlement,'unverified');
 assert.equal(result.domain.outcome,'purchased_procedure_used');
});

test('purchase evidence export binds exact operation, job, request, answer digest, and procedure',async()=>{
 const report=await purchasedRun();
 const exported=await exportedPurchase();
 const bundle={bundle_format:'agsemo-console-evidence/1',source_report:report,purchase_evidence:exported};
 const result=verifyEvidenceDocument(bundle);
 assert.equal(result.status,'verified');
 assert.deepEqual(result.purchaseBindings.checks,{operation:true,job:true,request:true,answer:true,procedure:true});
 for(const [field,value] of [
  ['operation_id','other-op'],['job_id','other-job'],['request_hash','f'.repeat(64)],
  ['answer','{}'],['answer_sha256','e'.repeat(64)],
 ] as const) {
  const tampered=clone(bundle);
  (tampered.purchase_evidence as Record<string,unknown>)[field]=value;
  const checked=verifyEvidenceDocument(tampered);
  assert.notEqual(checked.status,'verified',`accepted altered ${field}`);
 }
 const alteredProcedure=clone(bundle);
 alteredProcedure.source_report.transfer.capsule.procedure.steps.push({op:'return',value:{literal:'tampered'}});
 const checkedProcedure=verifyEvidenceDocument(alteredProcedure);
 assert.notEqual(checkedProcedure.status,'verified','accepted altered signed procedure');
});

test('producer attribution survives exported bound bundle and rejects malformed or secret values',async()=>{
 const report=await purchasedRun();
 const legacy=await exportedPurchase();
 const receiptHash='0x'+'ab'.repeat(32);
 const response=normalizeJobResponse({status:'complete',jobId:legacy.job_id,answer:legacy.answer,costUsd:legacy.reported_cost_usd,
  conversationId:'conversation-1',messageId:'message-1',sources:[{id:'source-1',providerId:'provider-1',receipt_hash:receiptHash}]},
  {endpoint:'POST /agent/chat',observedAt:'2026-12-04T12:00:00.000Z',rawResponse:'{"status":"complete"}'});
 const produced=buildPurchaseEvidence({id:legacy.operation_id,requestHash:legacy.request_hash,reserved:legacy.cap_micro_usdc,
  state:legacy.state,created_at:legacy.created_at,http_status:legacy.http_status,jobId:legacy.job_id,response} as any);
 const bundle={bundle_format:'agsemo-autonomous-evidence/1',source_report:report,purchase_evidence:{...legacy,...produced}};
 assert.equal(verifyEvidenceDocument(bundle).status,'verified');
 for(const mutate of [
  (a:Record<string,any>)=>{a.reported_provider_ids=['anjoman_secret'];},
  (a:Record<string,any>)=>{a.extra='unrecognized';},
  (a:Record<string,any>)=>{a.raw_response_sha256=null;a.serialization_sha256=null;},
 ]) {
  const changed=clone(bundle);assert.ok(changed.purchase_evidence.provider_attribution);mutate(changed.purchase_evidence.provider_attribution);
  assert.equal(verifyEvidenceDocument(changed).status,'invalid');
 }
});

test('raw legacy signed transfer remains verifiable with its existing verifier contract',async()=>{
 const report=await purchasedRun();
 const result=verifyEvidence(report.transfer);
 assert.equal(result.valid,true);
 const dispatched=verifyEvidenceDocument(report.transfer);
 assert.equal(dispatched.status,'verified');
 assert.equal(dispatched.executionAuthorization,'not-authorized');
});

test('autonomous and console envelopes preserve evidence status and exact bundle shape',async()=>{
 const report=await purchasedRun();
 const auto={bundle_format:'agsemo-autonomous-evidence/1',source_report:report,purchase_evidence:await exportedPurchase()};
 assert.equal(verifyEvidenceDocument(auto).status,'verified');
 const consoleBundle={bundle_format:'agsemo-console-evidence/1',source_report:report,purchase_evidence:await exportedPurchase()};
 assert.equal(verifyEvidenceDocument(consoleBundle).status,'verified');
 const legacyBundle={bundle_format:'agsemo-console-evidence/1',source_report:report.transfer};
 assert.equal(verifyEvidenceDocument(legacyBundle).domain.status,'recorded');
 assert.equal(verifyEvidenceDocument(legacyBundle).status,'not-applicable','transfer is not a purchase receipt');
});

test('verification CLI accepts the committed console purchase export shape',async(t)=>{
 const report=await purchasedRun();
 const consoleBundle={bundle_format:'agsemo-console-evidence/1',source_report:report,purchase_evidence:await exportedPurchase()};
 const dir=await mkdtemp(join(tmpdir(),'evidence-dispatch-'));
 try {
  const file=join(dir,'bundle.json');
  await writeFile(file,JSON.stringify(consoleBundle));
  const cliRun=runCli(file);
  // The managed sandbox blocks subprocess creation; the same CLI assertions run in normal Node CI.
  if(cliRun.errorCode==='EPERM') {t.skip('sandbox blocks child processes');return;}
  assert.equal(cliRun.exitCode,0,cliRun.output);
  const cli=JSON.parse(cliRun.output.trim());
  assert.equal(cli.status,'verified');
  assert.equal(cli.executionAuthorization,'not-authorized');
  await writeFile(file,JSON.stringify({bundle_format:'unknown/99',source_report:report}));
  const invalidCli=runCli(file);
  assert.equal(invalidCli.exitCode,1);
  assert.equal(JSON.parse(invalidCli.output).status,'invalid');
 } finally {await rm(dir,{recursive:true,force:true});}
});

test('rejected and unresolved purchases do not become successful evidence',async()=>{
 const report=await purchasedRun();
 for(const overrides of [
  {outcome:'purchased_procedure_rejected',used_purchased_content:false},
  {outcome:'delivery_unresolved',purchase_state:'unknown',job_id:null,used_purchased_content:false},
  {outcome:'not_purchased',purchase_state:null,job_id:null,used_purchased_content:false},
 ]) {
  const candidate={...clone(report),...overrides,transfer:null};
  const result=verifyEvidenceDocument(candidate);
  assert.notEqual(result.domain.status,'verified');
  assert.notEqual(result.domain.outcome,'purchased_procedure_used');
 }
});

test('a generated synthetic fixture is verifiable but cannot be represented as live independent evidence',async()=>{
 const demo=await import('../src/demo.mts');
 const report=await demo.runDemo();
 const result=verifyEvidenceDocument(report);
 assert.equal(result.status,'verified');
 assert.equal(report.mode,'synthetic');
 assert.equal(result.identityTrust,'embedded-only');
 assert.equal(result.executionAuthorization,'not-authorized');
 assert.ok(report.origin.toLowerCase().includes('synthetic'));
 assert.equal(report.provider_evidence,null);
});

test('answer digest, capsule signature, attestation signature, and job binding tampering fail closed',async()=>{
 const report=await purchasedRun();
 const exported=await exportedPurchase();
 const bound={bundle_format:'agsemo-autonomous-evidence/1',source_report:report,purchase_evidence:exported};
 const mutations:Array<[string,(value:Record<string,any>)=>void]>=[
  ['answer digest',value=>{value.source_report.answer_sha256='0'.repeat(64);}],
  ['capsule signature',value=>{value.source_report.transfer.capsule.integrity.signature='A'.repeat(88);}],
  ['attestation signature',value=>{value.source_report.transfer.attestation.signature='A'.repeat(88);}],
  ['provider job binding',value=>{value.source_report.transfer.provider_evidence.job_id='different-job';}],
  ['report job binding',value=>{value.source_report.job_id='different-job';}],
 ];
 for(const [label,mutate] of mutations) {
  const changed=clone(bound);mutate(changed);
  const result=verifyEvidenceDocument(changed);
  assert.notEqual(result.status,'verified',`accepted altered ${label}`);
 }
});

test('unsigned gate claims cannot change a recorded gate verdict into a verified verdict',async()=>{
 const report=await purchasedRun();
 const exported=await exportedPurchase();
 const original={bundle_format:'agsemo-autonomous-evidence/1',source_report:report,purchase_evidence:exported};
 report.transfer.checks.malicious=false;
 const failedClaim=verifyEvidenceDocument(original);
 report.transfer.checks.malicious=true;
 const passedClaim=verifyEvidenceDocument(original);
 assert.equal(failedClaim.status,'verified');
 assert.equal(passedClaim.status,'verified');
 assert.equal(failedClaim.integrity.valid,true);
 assert.equal(passedClaim.integrity.valid,true);
 assert.equal(failedClaim.domain.status,'recorded');
 assert.equal(passedClaim.domain.status,'recorded');
 assert.equal(failedClaim.gateClaims.checks.malicious,false);
 assert.equal(passedClaim.gateClaims.checks.malicious,true);
 assert.equal(failedClaim.gateClaims.freshlyRecomputed,false);
 assert.equal(passedClaim.gateClaims.freshlyRecomputed,false);
 assert.equal(passedClaim.executionAuthorization,'not-authorized');
});

test('historical evidence whose signed validity has expired remains verifiable, never executable',async()=>{
 const report=await purchasedRun();
 assert.ok(Date.parse(report.transfer.capsule.validity.expires_at)<Date.now(),'committed fixture should be historical and expired');
 const result=verifyEvidenceDocument({bundle_format:'agsemo-autonomous-evidence/1',source_report:report,purchase_evidence:await exportedPurchase()});
 assert.equal(result.status,'verified');
 assert.equal(result.executionAuthorization,'not-authorized');
});

test('dispatcher rejects excessive depth, cycles, and oversized text before evidence parsing',()=>{
 let nested:Record<string,unknown>={};
 let cursor=nested;
 for(let i=0;i<70;i++) {const child:Record<string,unknown>={};cursor.child=child;cursor=child;}
 const deep=verifyEvidenceDocument(nested);
 assert.equal(deep.status,'invalid');
 assert.match(deep.schema.reason??'',/nesting depth 64/);

 const cyclic:Record<string,unknown>={};cyclic.self=cyclic;
 const cycleResult=verifyEvidenceDocument(cyclic);
 assert.equal(cycleResult.status,'invalid');
 assert.match(cycleResult.schema.reason??'',/cycle or repeated object reference/);

 const oversized=verifyEvidenceDocument({answer:'x'.repeat(5*1024*1024+1)});
 assert.equal(oversized.status,'invalid');
 assert.match(oversized.schema.reason??'',/text bytes/);
});
