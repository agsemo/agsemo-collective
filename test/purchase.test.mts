import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {PurchaseJournal} from '../src/purchase.mts';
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
  assert.deepEqual(operation.response,{status:'complete',jobId:'job-1',answer:'{"procedure":true}',costUsd:0.01,reason:null});
  assert.deepEqual(requests,[
   {url:'https://backend.telegraphprotocol.com/agent/chat',method:'POST'},
   {url:'https://backend.telegraphprotocol.com/agent/jobs/job-1',method:'GET'},
  ]);
 }finally{await rm(directory,{recursive:true,force:true});}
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
