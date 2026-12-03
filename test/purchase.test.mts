import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {normalizeJobResponse,PurchaseJournal} from '../src/purchase.mts';
import {createHash} from 'node:crypto';
test('lost response holds budget across restart and never repeats purchase',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));let calls=0;
 try {
  const config={directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async()=>{calls++;throw Error('lost response');}};
  const request={id:'a',message:'Public task',maxMicroUsdc:60};
  assert.equal((await new PurchaseJournal(config).perform(request)).state,'unknown');
  assert.equal((await new PurchaseJournal(config).perform(request)).state,'unknown');assert.equal(calls,1);
  await assert.rejects(new PurchaseJournal(config).perform({...request,id:'b'}),/budget/);
  await assert.rejects(new PurchaseJournal(config).perform({...request,message:'changed'}),/conflict/);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('reconciles an existing job with GET and preserves reported cost separately',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));const methods:string[]=[];
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async(url,options)=>{methods.push(options?.method??'GET');return {ok:true,status:200,json:async()=>methods.length===1?{status:'running',jobId:'job-1'}:{id:'job-1',status:'complete',answer:'{}',costUsd:0.00001}};}});
  assert.equal((await journal.perform({id:'a',message:'Public task',maxMicroUsdc:60})).state,'running');
  assert.equal((await journal.reconcile('a')).state,'delivered');assert.deepEqual(methods,['POST','GET']);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('normalizes the authenticated GET completed-job envelope and binds it to the requested job',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));const requests:{url:string;method:string}[]=[];
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async(url,options)=>{
   requests.push({url:String(url),method:options?.method??'GET'});
   return {ok:true,status:200,json:async()=>requests.length===1
    ?{status:'running',jobId:'job-1'}
    :{id:'job-1',conversationId:'conversation-1',question:'task',status:'completed',outcome:'complete',reason:null,error:null,costUsd:0.01,answer:'{"procedure":true}',timings:{},startedAt:'2026-12-01T00:00:00Z',finishedAt:'2026-12-01T00:00:01Z'}};
  }});
  assert.equal((await journal.perform({id:'get-complete',message:'Public task',maxMicroUsdc:60})).state,'running');
  const operation=await journal.reconcile('get-complete');
  assert.equal(operation.state,'delivered');
  assert.deepEqual({status:operation.response?.status,jobId:operation.response?.jobId,answer:operation.response?.answer,costUsd:operation.response?.costUsd,reason:operation.response?.reason},
   {status:'complete',jobId:'job-1',answer:'{"procedure":true}',costUsd:0.01,reason:null});
  assert.equal(operation.response?.attribution?.endpoint,'GET /agent/jobs/{jobId}');
  assert.equal(operation.response?.attribution?.raw_response_sha256,null,'JSON-only test adapter must not claim to have raw bytes');
  assert.match(operation.response?.attribution?.serialization_sha256??'',/^[a-f0-9]{64}$/);
  assert.deepEqual(requests,[
   {url:'https://backend.telegraphprotocol.com/agent/chat',method:'POST'},
   {url:'https://backend.telegraphprotocol.com/agent/jobs/job-1',method:'GET'},
  ]);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('normalizes bounded provider attribution from documented job reply and hashes exact response bytes',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));
 const raw=JSON.stringify({status:'complete',jobId:'job-attr',conversationId:'conv-1',messageId:'msg-2',answer:'{}',costUsd:0.01,
  sources:[{id:'src-3',providerId:'provider-4',receiptHash:'receipt-5',url:'https://private.example/path',raw:{secret:'not retained'}}],
  providers:[{miner_id:'miner-6',walletAddress:'0x'+'ab'.repeat(20)}],receipts:['receipt-7','https://private.example/receipt'],debug:{authorization:'Bearer fake'}});
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async()=>({ok:true,status:200,text:async()=>raw,json:async()=>{throw Error('text should be preferred');}})});
  const op=await journal.perform({id:'attribution',message:'Public task',maxMicroUsdc:60});
  const attribution=op.response?.attribution;assert.ok(attribution);
  assert.equal(attribution.schema_version,1);assert.equal(attribution.endpoint,'POST /agent/chat');
  assert.equal(attribution.raw_response_sha256,createHash('sha256').update(raw).digest('hex'));
  assert.equal(attribution.serialization_sha256,null,'raw text digest is distinct from a reserialized JSON digest');
  assert.equal(attribution.conversation_id,'conv-1');assert.equal(attribution.message_id,'msg-2');
  assert.deepEqual(attribution.source_ids,['src-3']);assert.deepEqual(attribution.reported_provider_ids,['provider-4','miner-6']);
  assert.deepEqual(attribution.reported_receipt_ids,['receipt-7','receipt-5']);
  const saved=JSON.stringify(await journal.inspect('attribution'));
  for(const omitted of ['private.example','walletAddress','not retained','authorization','debug'])assert.ok(!saved.includes(omitted),`did not persist ${omitted}`);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('omits malformed, unsafe and oversized attribution fields without retaining arbitrary data',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));
 const fakeKey='anj'+'oman_'+'FAKE'+'KEYVALUE12345';
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async()=>({
   ok:true,status:200,json:async()=>({status:'complete',jobId:'job-safe',answer:'{}',sources:[{id:'https://private.example',providerId:fakeKey,receipt_id:'bad/value'},{id:'BearerToken'},{id:'anjomanCredential'},{id:'tgkCredential'}],steps:Array.from({length:17},(_,index)=>({providerId:`provider-${index}`})),raw:{payload:'omit'}}),
  })});
  const op=await journal.perform({id:'unsafe-attribution',message:'Public task',maxMicroUsdc:60});
  assert.ok(op.response?.attribution);assert.equal(op.response?.attribution?.source_ids,null);
  assert.equal(op.response?.attribution?.reported_provider_ids,null);assert.equal(op.response?.attribution?.reported_receipt_ids,null);
  assert.ok(!JSON.stringify(op).includes(fakeKey));assert.ok(!JSON.stringify(op).includes('private.example'));assert.ok(!JSON.stringify(op).includes('payload'));
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('malformed attribution container shapes are absent from normalized responses',()=>{
 const response=normalizeJobResponse({status:'partial',sources:{url:'https://private.example'},providers:'not-a-list',receipts:{receiptId:'not-an-array'},steps:'unbounded'},
  {endpoint:'GET /agent/jobs/{jobId}',observedAt:'2026-12-03T20:50:00.000Z'});
 assert.deepEqual(response.attribution?.source_ids,null);
 assert.deepEqual(response.attribution?.reported_provider_ids,null);
 assert.deepEqual(response.attribution?.reported_receipt_ids,null);
});
test('JSON serialization digest is clearly distinct from an unavailable raw-body digest',()=>{
 const raw=' { "status":"complete", "jobId":"job-format", "answer":"{}" } ';
 const parsed=JSON.parse(raw);
 const response=normalizeJobResponse(parsed,{endpoint:'GET /agent/jobs/{jobId}',observedAt:'2026-12-03T20:50:00.000Z'});
 assert.equal(response.attribution?.raw_response_sha256,null);
 assert.equal(response.attribution?.serialization_sha256,createHash('sha256').update(JSON.stringify(parsed)).digest('hex'));
 assert.notEqual(response.attribution?.serialization_sha256,createHash('sha256').update(raw).digest('hex'));
});
test('preserves a failed GET outcome under delivered transport state and does not poll again',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));let calls=0;
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async()=>{
   calls++;
   return {ok:true,status:200,json:async()=>calls===1
    ?{status:'running',jobId:'job-failed'}
    :{id:'job-failed',conversationId:'conversation-1',question:'task',status:'failed',outcome:'failed',reason:'not_answered',error:null,costUsd:0.01,answer:'provider failure',timings:{},startedAt:'2026-12-01T00:00:00Z',finishedAt:'2026-12-01T00:00:01Z'}};
  }});
  await journal.perform({id:'get-failed',message:'Public task',maxMicroUsdc:60});
  const operation=await journal.reconcile('get-failed');
  assert.equal(operation.state,'delivered');
  assert.equal(operation.response?.status,'failed');
  assert.equal(operation.response?.costUsd,0.01);
  assert.equal(operation.response?.reason,'not_answered');
  const terminal=await journal.reconcile('get-failed');
  assert.equal(terminal.state,'delivered');
  assert.equal(terminal.response?.status,'failed');
  assert.equal(calls,2);
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('accepts a matching jobId when a GET response does not include id',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));let calls=0;
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async()=>{
   calls++;
   return {ok:true,status:200,json:async()=>calls===1
    ?{status:'running',jobId:'job-alias'}
    :{jobId:'job-alias',status:'completed',outcome:'complete',answer:'{}',costUsd:0.01}};
  }});
  await journal.perform({id:'get-alias',message:'Public task',maxMicroUsdc:60});
  const operation=await journal.reconcile('get-alias');
  assert.equal(operation.state,'delivered');
  assert.equal(operation.response?.jobId,'job-alias');
  assert.equal(operation.response?.status,'complete');
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('rejects a GET response whose id does not match the requested job',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));let calls=0;
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async()=>{
   calls++;
   return {ok:true,status:200,json:async()=>calls===1
    ?{status:'running',jobId:'job-expected'}
    :{id:'job-other',status:'completed',outcome:'complete',answer:'{}',costUsd:0.01}};
  }});
  await journal.perform({id:'get-mismatch',message:'Public task',maxMicroUsdc:60});
  await assert.rejects(journal.reconcile('get-mismatch'),/Mismatched job id/);
  const unchanged=await journal.inspect('get-mismatch');
  assert.equal(unchanged.jobId,'job-expected');
  assert.equal(unchanged.state,'running');
  assert.equal(unchanged.response?.status,'running');
 }finally{await rm(directory,{recursive:true,force:true});}
});
test('malformed provider response remains unknown without automatic retry',async()=>{
 const directory=await mkdtemp(join(tmpdir(),'collective-'));let calls=0;
 try {
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async()=>{calls++;return {ok:true,status:200,json:async()=>({status:'invented',costUsd:-1})};}});
  const request={id:'bad-response',message:'Public task',maxMicroUsdc:50};
  assert.equal((await journal.perform(request)).state,'unknown');
  assert.equal((await journal.perform(request)).state,'unknown');assert.equal(calls,1);
 }finally{await rm(directory,{recursive:true,force:true});}
});
