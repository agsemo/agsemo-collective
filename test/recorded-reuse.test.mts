import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {runRecordedReuse} from '../src/recorded-reuse.mts';
import type {CoordinatorTask} from '../src/coordinator.mts';
import {verifyEvidenceDocument} from '../src/evidence-dispatch.mts';
import {parseFlatProcedure} from '../src/flat-procedure.mts';
import {canonicalJson,type Json} from '../src/runtime.mts';

const execFileAsync=promisify(execFile);
const purchasePath=fileURLToPath(new URL('../examples/telegraph-purchase.json',import.meta.url));
const reportPath=fileURLToPath(new URL('../examples/telegraph-purchased-run.json',import.meta.url));
const scriptPath=fileURLToPath(new URL('../scripts/recorded-reuse.mts',import.meta.url));
const noNetwork='data:text/javascript,globalThis.fetch=()=>{throw new Error("NETWORK_FORBIDDEN")};';
const hash=(value:Uint8Array|string)=>createHash('sha256').update(value).digest('hex');
const clone=<T,>(value:T):T=>structuredClone(value);
const taskA:CoordinatorTask={seed:'recorded-first-seed',records:53,pageSize:5,category:'fire',version:'v1'};
const taskB:CoordinatorTask={seed:'recorded-second-seed',records:87,pageSize:8,category:'water',version:'v1'};

async function fixtures(){
 const purchaseBytes=await readFile(purchasePath),autonomousBytes=await readFile(reportPath);
 return {purchaseBytes,autonomousBytes,purchase:JSON.parse(purchaseBytes.toString('utf8')) as Record<string,any>,autonomous:JSON.parse(autonomousBytes.toString('utf8')) as Record<string,any>};
}

test('recorded purchase is admitted as a fresh local artifact, reused by a separate process, and rejected on contract drift',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'recorded-reuse-')),statePath=join(dir,'state.json');
 const {purchaseBytes,autonomousBytes,purchase,autonomous}=await fixtures();
 try{
  const historicalVerification=verifyEvidenceDocument({bundle_format:'agsemo-console-evidence/1',source_report:autonomous,purchase_evidence:purchase});
  assert.equal(historicalVerification.status,'verified');assert.equal(historicalVerification.identityTrust,'embedded-only');assert.equal(historicalVerification.executionAuthorization,'not-authorized');
  assert.equal(purchase.schema_version,1);assert.equal(purchase.state,'delivered');assert.equal(purchase.response_status,'complete');
  assert.equal(autonomous.outcome,'purchased_procedure_used');assert.equal(autonomous.used_purchased_content,true);
  assert.equal(purchase.operation_id,autonomous.operation_id);assert.equal(purchase.job_id,autonomous.job_id);
  assert.equal(purchase.request_hash,autonomous.request_sha256);assert.equal(purchase.answer_sha256,autonomous.answer_sha256);
  assert.equal(autonomous.transfer.capsule.validity.expires_at,'2026-12-01T22:59:08.538Z');
  assert.ok(Date.parse(autonomous.transfer.capsule.validity.expires_at)<Date.now(),'historical capsule is expired and is used only as signed evidence');

  const first=await runRecordedReuse({statePath,task:taskA,purchaseBytes,autonomousBytes});
  assert.equal(first.task.status,'verified');assert.equal(first.task.origin,'operator-supplied');
  assert.equal(first.task.acquisitionCalls,1);assert.equal(first.task.purchaseCalls,0);
  assert.equal(first.task.purchaseProvenance?.purchaseEvidenceSha256,hash(purchaseBytes));
  assert.equal(first.task.purchaseProvenance?.autonomousReportSha256,hash(autonomousBytes));
  assert.equal(first.task.purchaseProvenance?.operationId,purchase.operation_id);
  assert.equal(first.task.purchaseProvenance?.jobId,purchase.job_id);
  assert.equal(first.task.purchaseProvenance?.requestSha256,purchase.request_hash);
  assert.equal(first.task.purchaseProvenance?.answerSha256,purchase.answer_sha256);
  assert.equal(first.task.purchaseProvenance?.reportedCostUsd,null);assert.equal(first.task.purchaseProvenance?.settlement,'unverified');
  assert.equal(first.snapshot.artifacts.length,1);
  const savedArtifact=first.snapshot.artifacts[0]!;
  const historicProcedure=autonomous.transfer.capsule.procedure;
  assert.equal(canonicalJson(parseFlatProcedure(purchase.answer) as unknown as Json),canonicalJson(historicProcedure as unknown as Json),'the original flat answer parses unchanged to the procedure in the historical report');
  assert.deepEqual(savedArtifact.procedure,historicProcedure,'the exact parsed purchased procedure is admitted without repair');
  assert.notEqual(savedArtifact.capsuleDigest,autonomous.transfer.capsule.integrity.digest,'the historical signed capsule itself is not reused');
  assert.ok(Date.parse(savedArtifact.capsule.validity.expires_at)>Date.now(),'the newly signed local capsule has fresh validity');
  const capsuleDigest=savedArtifact.capsuleDigest,procedureDigest=savedArtifact.procedureDigest;

  const taskBPath=join(dir,'task-b.json');await writeFile(taskBPath,JSON.stringify(taskB));
  const childEnv={...process.env};delete childEnv.NODE_TEST_CONTEXT;
  const child=await execFileAsync(process.execPath,['--import',noNetwork,scriptPath,statePath,taskBPath],{env:childEnv,timeout:30000});
  assert.notEqual(child.stdout,'',child.stderr);
  const reused=JSON.parse(child.stdout) as Record<string,any>;
  assert.equal(reused.status,'reused');assert.notEqual(reused.task_id,first.task.taskId);
  assert.equal(reused.capsule_digest,capsuleDigest);assert.equal(reused.procedure_digest,procedureDigest);
  assert.equal(reused.acquisition_calls,0);assert.equal(reused.purchase_calls,0);assert.ok(reused.output_count>0);
  assert.deepEqual(reused.purchase_provenance,first.task.purchaseProvenance,'saved provenance survives process restart');

  const refused=await runRecordedReuse({statePath,task:{...taskB,version:'v2',reuseCapsuleDigest:capsuleDigest}});
  assert.equal(refused.task.status,'refused');assert.equal(refused.task.reason,'incompatible-contract');
  assert.equal(refused.task.connectorCalls,0);assert.equal(refused.task.acquisitionCalls,0);assert.equal(refused.task.purchaseCalls,0);
  assert.equal(refused.snapshot.artifacts[0]?.capsuleDigest,capsuleDigest);
  assert.equal(await readFile(purchasePath,'utf8'),purchaseBytes.toString('utf8'),'original purchase export stays byte-for-byte unchanged');
  assert.equal(await readFile(reportPath,'utf8'),autonomousBytes.toString('utf8'),'original autonomous report stays byte-for-byte unchanged');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('mismatched purchase bindings and tampered answer are rejected before coordinator state admission',async()=>{
 const original=await fixtures();
 const mutations:Array<[string,(purchase:Record<string,any>,autonomous:Record<string,any>)=>void]>=[
  ['job id',purchase=>{purchase.job_id='mismatched-job';}],
  ['request hash',purchase=>{purchase.request_hash='f'.repeat(64);}],
  ['answer bytes',purchase=>{purchase.answer+='\n';}],
  ['answer digest',purchase=>{purchase.answer_sha256='e'.repeat(64);}],
  ['report job id',(_purchase,autonomous)=>{autonomous.job_id='mismatched-job';}],
 ];
 for(const [label,mutate] of mutations){
  const dir=await mkdtemp(join(tmpdir(),'recorded-reuse-reject-')),statePath=join(dir,'state.json');
  try{
   const purchase=clone(original.purchase),autonomous=clone(original.autonomous);mutate(purchase,autonomous);
   let rejected=false;
   try{await runRecordedReuse({statePath,task:taskA,purchaseBytes:Buffer.from(JSON.stringify(purchase)),autonomousBytes:Buffer.from(JSON.stringify(autonomous))});}
   catch(error){rejected=error instanceof Error;}
   assert.equal(rejected,true,`expected ${label} mismatch to reject before the coordinator runs`);
   await assert.rejects(access(statePath),{code:'ENOENT'},`${label} mismatch must not create coordinator state`);
  }finally{await rm(dir,{recursive:true,force:true});}
 }
 assert.equal(await readFile(purchasePath,'utf8'),original.purchaseBytes.toString('utf8'));
 assert.equal(await readFile(reportPath,'utf8'),original.autonomousBytes.toString('utf8'));
});
