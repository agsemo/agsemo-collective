import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,writeFile,rm,readdir,mkdir} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PurchaseJournal} from '../src/purchase.mts';

const fakeKey='anj'+'oman_'+'FAKE'+'KEYVALUE12345';
const base='https://backend.telegraphprotocol.com';

async function fixture(t: {after(fn:()=>Promise<void>):void}, response:()=>unknown|Promise<unknown>) {
 const root=await mkdtemp(join(tmpdir(),'accounting-refresh-'));
 t.after(()=>rm(root,{recursive:true,force:true}));
 const journalDir=join(root,'journal');
 await mkdir(journalDir);
 const original=JSON.stringify({
  'op-1':{id:'op-1',requestHash:'a'.repeat(64),reserved:300000,state:'delivered',created_at:'2026-01-02T03:04:05.000Z',http_status:200,jobId:'job-1',
   response:{status:'complete',jobId:'job-1',answer:'{"result":"ok"}',costUsd:null}},
 },null,2);
 await writeFile(join(journalDir,'operations.json'),original);
 const calls:Array<{url:string;method:string;authorization:string|undefined}> = [];
 const journal=new PurchaseJournal({directory:journalDir,totalMicroUsdc:300000,apiKey:fakeKey,fetchImpl:async(url,options)=>{
  calls.push({url:String(url),method:options?.method??'GET',authorization:new Headers(options?.headers).get('authorization')??undefined});
  return {ok:true,status:200,json:async()=>await response()};
 }});
 return {root,journalDir,original,calls,journal};
}

function assertOnlyBoundGet(calls:Array<{url:string;method:string;authorization:string|undefined}>) {
 assert.equal(calls.length,1);
 assert.equal(calls[0]?.url,`${base}/agent/jobs/job-1`);
 assert.equal(calls[0]?.method,'GET');
 assert.equal(calls[0]?.authorization,`Bearer ${fakeKey}`);
}

test('refresh reads delivered job by bound id with GET, preserves operation bytes, and appends idempotent-safe observations',async t=>{
 const h=await fixture(t,()=>({status:'complete',jobId:'job-1',costUsd:0.00042}));
 const first=await h.journal.refreshAccounting('op-1');
 assertOnlyBoundGet(h.calls);
 assert.deepEqual({operation_id:first.operation_id,request_hash:first.request_hash,job_id:first.job_id,reserved_micro_usdc:first.reserved_micro_usdc},
  {operation_id:'op-1',request_hash:'a'.repeat(64),job_id:'job-1',reserved_micro_usdc:300000});
 assert.equal(first.reported_cost_usd,0.00042);
 assert.equal(first.accounting_state,'provider_reported');
 assert.equal(first.settlement,'unverified');
 assert.equal(await readFile(join(h.journalDir,'operations.json'),'utf8'),h.original);
 assert.equal((await h.journal.getAccountingSupplements('op-1')).length,1);
 const second=await h.journal.refreshAccounting('op-1');
 assertOnlyBoundGet(h.calls.slice(1));
 assert.notEqual(second.observation_id,first.observation_id);
 assert.equal((await h.journal.getAccountingSupplements('op-1')).length,2,'repeat refresh appends a separately identified observation');
 assert.equal(await readFile(join(h.journalDir,'operations.json'),'utf8'),h.original);
});

test('unknown cost and HTTP timeout append no settlement and preserve the reserved amount',async t=>{
 const h=await fixture(t,()=>({status:'complete',jobId:'job-1',costUsd:null}));
 const observation=await h.journal.refreshAccounting('op-1');
 assert.equal(observation.reported_cost_usd,null);
 assert.equal(observation.accounting_state,'unknown');
 assert.equal(observation.settlement,'unverified');
 assert.equal(observation.reserved_micro_usdc,300000);
 assert.equal((await h.journal.inspect('op-1')).reserved,300000);

 const timeoutRoot=await mkdtemp(join(tmpdir(),'accounting-timeout-'));
 t.after(()=>rm(timeoutRoot,{recursive:true,force:true}));
 const timeoutDir=join(timeoutRoot,'journal');
 await mkdir(timeoutDir);
 const original=JSON.stringify({'op-1':{id:'op-1',requestHash:'a'.repeat(64),reserved:300000,state:'delivered',created_at:'2026-01-02T03:04:05.000Z',jobId:'job-1',response:{status:'complete',jobId:'job-1'}}});
 await writeFile(join(timeoutDir,'operations.json'),original);
 const timeoutJournal=new PurchaseJournal({directory:timeoutDir,totalMicroUsdc:300000,apiKey:fakeKey,fetchImpl:async()=>{throw new Error('timeout');}});
 await assert.rejects(timeoutJournal.refreshAccounting('op-1'));
 assert.equal((await timeoutJournal.inspect('op-1')).reserved,300000);
 assert.equal(await readFile(join(timeoutDir,'operations.json'),'utf8'),original);
 assert.deepEqual(await readdir(timeoutDir),['operations.json']);
});

test('mismatched provider identity is rejected without changing reservation or journal bytes',async t=>{
 const h=await fixture(t,()=>({status:'complete',jobId:'another-job',costUsd:0.0001}));
 await assert.rejects(h.journal.refreshAccounting('op-1'),/mismatch|job id/i);
 assert.equal((await h.journal.inspect('op-1')).reserved,300000);
 assertOnlyBoundGet(h.calls);
 assert.equal(await readFile(join(h.journalDir,'operations.json'),'utf8'),h.original);
 assert.deepEqual(await readdir(h.journalDir),['operations.json']);
});

test('cost above the reserved cap is flagged as an incident, never treated as settlement',async t=>{
 const h=await fixture(t,()=>({status:'complete',jobId:'job-1',costUsd:0.9}));
 const observation=await h.journal.refreshAccounting('op-1');
 assert.equal(observation.cost_above_reserved_cap,true);
 assert.equal(observation.reserved_micro_usdc,300000);
 assert.equal(observation.reported_cost_usd,0.9);
 assert.equal(observation.settlement,'unverified');
 assert.equal(await readFile(join(h.journalDir,'operations.json'),'utf8'),h.original);
});

test('supplement fields are bounded and provider secrets or unallowlisted fields are not persisted',async t=>{
 const secret='secret-sentinel-must-not-leak';
 const h=await fixture(t,()=>({status:'complete',jobId:'job-1',costUsd:0.00042,answer:secret,apiKey:secret,account:secret,headers:{authorization:secret},request:{message:secret}}));
 const observation=await h.journal.refreshAccounting('op-1');
 const serialized=JSON.stringify(observation);
 for(const forbidden of [secret,'answer','apiKey','headers'])assert.ok(!serialized.includes(forbidden),`unexpected field/value ${forbidden}`);
 assert.deepEqual(Object.keys(observation).sort(),[
  'accounting_state','cost_above_reserved_cap','incident','job_id','job_status','observation_id','observed_at','operation_id','reported_cost_usd','request_hash','reserved_micro_usdc','schema_version','settlement','source',
 ].sort());
 assert.equal(observation.source,'authenticated_job_get');
 assert.ok(observation.observation_id.length<=64);
 assert.ok(observation.observed_at.length<=40);
 assert.equal(await readFile(join(h.journalDir,'operations.json'),'utf8'),h.original);
});
