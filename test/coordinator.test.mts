import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {AtomicFileCoordinatorStore,CoordinatorPersistenceError,SyntheticInventoryCoordinator,type CoordinatorTask,type PurchaseProvenanceReference} from '../src/coordinator.mts';
import {emitFailureReceipt} from '../src/coordinator-diagnostics.mts';
import {expectedRecords,expectedRecordsV2,generateInventory} from '../src/inventory-api.mts';
import {inventoryProcedure} from '../src/runtime.mts';

const access={tenant:'operator-a',collective:'synthetic-team'};
const purchaseProvenance:PurchaseProvenanceReference={purchaseEvidenceSha256:'a'.repeat(64),autonomousReportSha256:'b'.repeat(64),operationId:'op-17',jobId:'job-5',requestSha256:'c'.repeat(64),answerSha256:'d'.repeat(64),reportedCostUsd:null,settlement:'unverified'};

test('coordinator persists verified procedure and reuses its digest after coordinator restart',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inventory-coordinator-')),path=join(dir,'state.json');let acquisitions=0;
 const acquirer=async()=>{acquisitions++;return {procedure:inventoryProcedure(1001),origin:'injected-acquisition' as const,purchaseCalls:0,purchaseProvenance};};
 try{
  const first=new SyntheticInventoryCoordinator({access,store:new AtomicFileCoordinatorStore(path),acquireProcedure:acquirer});
  const taskA:CoordinatorTask={seed:'first-task',records:47,pageSize:6,category:'fire',version:'v1'};
  const verified=await first.run(taskA);
  assert.equal(verified.status,'verified');assert.equal(verified.acquisitionCalls,1);assert.equal(verified.purchaseCalls,0,'coordinator acquisition does not make payment calls');assert.ok(verified.connectorCalls>0);assert.equal(verified.actualCount,verified.records.length);
  assert.deepEqual(verified.purchaseProvenance,purchaseProvenance);
  assert.deepEqual([...verified.records].sort((a,b)=>a.id.localeCompare(b.id)),expectedRecords(generateInventory({seed:taskA.seed,count:taskA.records}),taskA.category));
  const digest=verified.capsuleDigest,procedureDigest=verified.procedureDigest,taskId=verified.taskId;
  assert.ok(digest);

  const restarted=new SyntheticInventoryCoordinator({access,store:new AtomicFileCoordinatorStore(path),acquireProcedure:acquirer});
  const taskB:CoordinatorTask={seed:'second-task',records:83,pageSize:9,category:'water',version:'v1'};
  const reused=await restarted.run(taskB);
  assert.equal(reused.status,'reused');assert.notEqual(reused.taskId,taskId);assert.equal(reused.capsuleDigest,digest);assert.equal(reused.procedureDigest,procedureDigest);
  assert.equal(reused.acquisitionCalls,0);assert.equal(reused.purchaseCalls,0);assert.ok(reused.connectorCalls>0);assert.equal(reused.actualCount,reused.records.length);
  assert.deepEqual(reused.purchaseProvenance,purchaseProvenance,'historic acquisition provenance is retained unchanged on reuse');
  assert.deepEqual([...reused.records].sort((a,b)=>a.id.localeCompare(b.id)),expectedRecords(generateInventory({seed:taskB.seed,count:taskB.records}),taskB.category));
  assert.equal(acquisitions,1,'restart reuses the saved artifact without acquisition');

  const refused=await restarted.run({...taskB,version:'v2',reuseCapsuleDigest:digest});
  assert.equal(refused.status,'refused');assert.equal(refused.reason,'incompatible-contract');assert.equal(refused.connectorCalls,0);assert.equal(refused.acquisitionCalls,0);assert.equal(refused.purchaseCalls,0);
  assert.equal(await restarted.revoke(digest,'operator revoked this local procedure'),true);
  const revoked=await restarted.run(taskB);assert.equal(revoked.status,'refused');assert.equal(revoked.reason,'artifact-revoked');assert.equal(revoked.connectorCalls,0);assert.equal(revoked.acquisitionCalls,0);assert.equal(revoked.purchaseCalls,0);
  const saved=await readFile(path,'utf8'),corrupt=JSON.parse(saved);corrupt.artifacts[0].procedure.steps[0].value={literal:'tampered'};
  await writeFile(path,JSON.stringify(corrupt));await assert.rejects(restarted.run(taskB),/Stored artifact digest mismatch/);await writeFile(path,saved);
  const state=JSON.parse(saved);
  assert.equal(state.artifacts.length,1);assert.equal(state.tasks.length,4);assert.equal(state.revision,5);
  assert.equal(state.artifacts[0].procedureDigest,procedureDigest);assert.ok(state.artifacts[0].nodes.length>0);assert.ok(state.artifacts[0].edges.length>=4);
  assert.ok(state.artifacts[0].edges.some((edge:{edge_kind:string})=>edge.edge_kind==='supports'));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('coordinator rejects invalid inputs before loading or calling acquisition',async()=>{
 let loads=0,acquisitions=0;
 const store={async load(){loads++;return {revision:0,access,artifacts:[],tasks:[]};},async save(){throw Error('must not save');}};
 const coordinator=new SyntheticInventoryCoordinator({access,store,acquireProcedure:async()=>{acquisitions++;return {procedure:inventoryProcedure(),origin:'injected-acquisition'};}});
 for(const task of [
  {seed:'x',records:0,pageSize:1,category:'fire',version:'v1'},
  {seed:'x',records:1,pageSize:101,category:'fire',version:'v1'},
  {seed:'x',records:1,pageSize:1,category:'unknown',version:'v1'},
  {seed:'x',records:1,pageSize:1,category:'fire',version:'v3'},
  {seed:'',records:1,pageSize:1,category:'fire',version:'v1'},
 ] as unknown[]){await assert.rejects(coordinator.run(task as CoordinatorTask),/Invalid|Unsupported/);}
 assert.equal(loads,0);assert.equal(acquisitions,0);
});

test('coordinator supports the incompatible v2 contract with its own oracle',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inventory-coordinator-v2-')),path=join(dir,'state.json');
 try{
  const coordinator=new SyntheticInventoryCoordinator({access,store:new AtomicFileCoordinatorStore(path)});
  const task:CoordinatorTask={seed:812,records:39,pageSize:4,category:'earth',version:'v2'};
  const result=await coordinator.run(task);
  assert.equal(result.status,'verified');assert.equal(result.purchaseCalls,0);assert.equal(result.acquisitionCalls,1);assert.ok(result.connectorCalls>0);
  assert.deepEqual([...result.records].sort((a,b)=>a.id.localeCompare(b.id)),expectedRecordsV2(generateInventory({seed:task.seed,count:task.records}),task.category));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('bounded runtime failure is persisted with attempted connector count and no admitted artifact',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inventory-coordinator-failed-')),path=join(dir,'state.json');
 try{
  const coordinator=new SyntheticInventoryCoordinator({access,store:new AtomicFileCoordinatorStore(path),acquireProcedure:async()=>({procedure:inventoryProcedure(1),origin:'injected-acquisition'})});
  const failed=await coordinator.run({seed:'too-many-pages',records:12,pageSize:2,category:'fire',version:'v1'});
  assert.equal(failed.status,'failed');assert.match(failed.reason??'',/runtime-failed: repeat_until exhausted/);
  assert.equal(failed.connectorCalls,1);assert.equal(failed.acquisitionCalls,1);assert.equal(failed.purchaseCalls,null);
  const snapshot=await new AtomicFileCoordinatorStore(path).load(access);
  assert.equal(snapshot.artifacts.length,0);assert.equal(snapshot.tasks.length,1);assert.equal(snapshot.tasks[0]?.status,'failed');assert.equal(snapshot.tasks[0]?.connectorCalls,1);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('expired cached artifact is refused before connector execution',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inventory-coordinator-expired-')),path=join(dir,'state.json');let clock=Date.now();
 try{
  const coordinator=new SyntheticInventoryCoordinator({access,store:new AtomicFileCoordinatorStore(path),clock:()=>clock,validityMs:1000});
  const task:CoordinatorTask={seed:'expiring',records:8,pageSize:4,category:'earth',version:'v1'};
  const first=await coordinator.run(task);assert.equal(first.status,'verified');
  clock+=1001;
  const expired=await coordinator.run(task);
  assert.equal(expired.status,'refused');assert.equal(expired.reason,'artifact-expired');assert.equal(expired.connectorCalls,0);assert.equal(expired.acquisitionCalls,0);assert.equal(expired.purchaseCalls,0);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('checker/admission failure is persisted with execution counts and no artifact',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inventory-coordinator-admission-')),path=join(dir,'state.json');
 try{
  const coordinator=new SyntheticInventoryCoordinator({access,store:new AtomicFileCoordinatorStore(path),admitArtifact:async()=>{throw Error('checker process unavailable');}});
  const failed=await coordinator.run({seed:'admission-error',records:8,pageSize:4,category:'fire',version:'v1'});
  assert.equal(failed.status,'failed');assert.equal(failed.failureCode,'admission_failed');assert.match(failed.reason??'',/checker process unavailable/);
  assert.ok(failed.connectorCalls>0);assert.ok(failed.actualCount>0);assert.equal(failed.acquisitionCalls,1);assert.equal(failed.purchaseCalls,0);
  const snapshot=await new AtomicFileCoordinatorStore(path).load(access);assert.equal(snapshot.artifacts.length,0);assert.equal(snapshot.tasks.length,1);assert.equal(snapshot.tasks[0]?.failureCode,'admission_failed');
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('malformed purchase provenance is rejected and persisted without admission',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inventory-coordinator-provenance-')),path=join(dir,'state.json');
 try{
  const coordinator=new SyntheticInventoryCoordinator({access,store:new AtomicFileCoordinatorStore(path),acquireProcedure:async()=>({procedure:inventoryProcedure(),origin:'operator-supplied',purchaseCalls:0,purchaseProvenance:{...purchaseProvenance,answerSha256:'not-a-hash'}})});
  const failed=await coordinator.run({seed:'bad-provenance',records:4,pageSize:2,category:'fire',version:'v1'});
  assert.equal(failed.status,'failed');assert.equal(failed.failureCode,'acquisition_failed');assert.equal(failed.connectorCalls,0);
  const snapshot=await new AtomicFileCoordinatorStore(path).load(access);assert.equal(snapshot.artifacts.length,0);assert.equal(snapshot.tasks[0]?.purchaseProvenance,null);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('persistence failure rejects result with explicit commit state',async()=>{
 let saves=0;
 const store={async load(){return {revision:0,access,artifacts:[],tasks:[]};},async save(){saves++;throw new CoordinatorPersistenceError('injected failure before commit','not_committed');}};
 const coordinator=new SyntheticInventoryCoordinator({access,store});
 await assert.rejects(coordinator.run({seed:'save-error',records:8,pageSize:4,category:'fire',version:'v1'}),(error:unknown)=>error instanceof CoordinatorPersistenceError&&error.commitState==='not_committed');
 assert.equal(saves,1);
});

test('admission failure receipt retains task identity and original stage when its state write fails',async()=>{
 const taskId='a1b2c3d4-e5f6-4789-a012-3456789abcde',taskHash='a'.repeat(64),secret='SECRET_SENTINEL';
 const store={async load(){return {revision:0,access,artifacts:[],tasks:[]};},async save(){throw new CoordinatorPersistenceError(secret,'not_committed');}};
 const coordinator=new SyntheticInventoryCoordinator({access,store,admitArtifact:async()=>{throw Error(secret);}});
 await assert.rejects(coordinator.run({seed:'diag',records:8,pageSize:4,category:'fire',version:'v1'},taskId,taskHash),(error:unknown)=>{
  assert.ok(error instanceof CoordinatorPersistenceError);assert.equal(error.commitState,'not_committed');
  assert.equal(error.diagnostic.task_id,taskId);assert.equal(error.diagnostic.task_input_sha256,taskHash);
  assert.equal(error.diagnostic.stage,'state_save');assert.equal(error.diagnostic.failure_stage,'admission');
  assert.equal(error.diagnostic.diagnostic_persistence_stage,'state_save');
  const diagnostic=error.diagnostic;
  let written='';emitFailureReceipt({taskId:diagnostic.task_id,taskInputSha256:diagnostic.task_input_sha256,stage:diagnostic.stage,errorCode:diagnostic.error_code,failureStage:diagnostic.failure_stage,diagnosticPersistenceStage:diagnostic.diagnostic_persistence_stage,commitState:diagnostic.commit_state},{write(value:string){written+=value;return true;}} as NodeJS.WriteStream);
  const receipt=JSON.parse(written);assert.equal(receipt.task_id,taskId);assert.equal(receipt.task_input_sha256,taskHash);assert.equal(receipt.failure_stage,'admission');assert.equal(receipt.commit_state,'not_committed');
  assert.ok(!written.includes(secret));assert.ok(!written.includes('admission-failed:'));
  return true;
 });
});

test('file state uses compare-and-swap and is bound to one operator scope',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'inventory-coordinator-cas-')),path=join(dir,'nested','state.json');
 try{
  const store=new AtomicFileCoordinatorStore(path),initial=await store.load(access);
  assert.equal(initial.revision,0);
  assert.equal(await store.save(access,0,{access,artifacts:[],tasks:[]}),1);
  await assert.rejects(store.save(access,0,{access,artifacts:[],tasks:[]}),/Stale coordinator revision/);
  await assert.rejects(store.load({tenant:'other-operator',collective:access.collective}),/scope mismatch/);
  const stat=await import('node:fs/promises').then(fs=>fs.stat(path));assert.equal(stat.mode&0o777,0o600);
 }finally{await rm(dir,{recursive:true,force:true});}
});
