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
  const journal=new PurchaseJournal({directory,totalMicroUsdc:100,apiKey:'test',fetchImpl:async(url,options)=>{methods.push(options?.method??'GET');return {ok:true,status:200,json:async()=>methods.length===1?{status:'running',jobId:'job-1'}:{status:'complete',answer:'{}',costUsd:0.00001}};}});
  assert.equal((await journal.perform({id:'a',message:'Public task',maxMicroUsdc:60})).state,'running');
  assert.equal((await journal.reconcile('a')).state,'delivered');assert.deepEqual(methods,['POST','GET']);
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
