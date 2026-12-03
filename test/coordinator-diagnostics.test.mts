import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {access,mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {failureReceipt,type DiagnosticContext} from '../src/coordinator-diagnostics.mts';

const execFileAsync=promisify(execFile);
const scriptPath=fileURLToPath(new URL('../scripts/recorded-reuse.mts',import.meta.url));
const coordinatorScriptPath=fileURLToPath(new URL('../scripts/coordinator.mts',import.meta.url));

test('state-save failure retains original stage and exact task-file hash in a separate CLI log',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'coordinator-save-receipt-')),state=join(dir,'state.json'),task=join(dir,'task.json'),procedure=join(dir,'procedure.json'),log=join(dir,'receipt.jsonl');
 const bytes=Buffer.from('{ "seed":"raw-byte-hash", "records":8, "pageSize":4, "category":"fire", "version":"v1" }\n');
 try{
  await writeFile(task,bytes);await writeFile(procedure,'{}');await writeFile(`${state}.lock`,'simulate existing writer');
  const {stdout}=await failedCommand([coordinatorScriptPath,state,task,procedure],log),receipt=JSON.parse(await readFile(log,'utf8'));
  assert.equal(stdout,'');assert.equal(receipt.stage,'state_save');assert.equal(receipt.failure_stage,'procedure_validation');assert.equal(receipt.diagnostic_persistence_stage,'state_save');
  assert.equal(receipt.task_input_sha256,createHash('sha256').update(bytes).digest('hex'));assert.equal(receipt.commit_state,'unknown');
  await assert.rejects(access(state),{code:'ENOENT'});
 }finally{await rm(dir,{recursive:true,force:true});}
});

async function failedCommand(command:string[],log:string){
 try{await execFileAsync(process.execPath,command,{timeout:30000});assert.fail('expected nonzero exit');}
 catch(error){const stderr=String((error as NodeJS.ErrnoException&{stderr?:string}).stderr??'');await writeFile(log,stderr);return {stdout:String((error as NodeJS.ErrnoException&{stdout?:string}).stdout??''),stderr};}
}

test('recorded-reuse parse failure emits a retained, allowlisted JSONL receipt with raw task digest',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'diagnostic-receipt-')),task=join(dir,'task.json'),log=join(dir,'failure.jsonl');
 const bytes=Buffer.from('{ "secret": "SECRET_SENTINEL",\n');await writeFile(task,bytes);
 try{
  let stderr='';try{await execFileAsync(process.execPath,[scriptPath,join(dir,'state.json'),task],{timeout:30000});assert.fail('expected nonzero exit');}catch(error){stderr=String((error as NodeJS.ErrnoException&{stderr?:string}).stderr??'');}
  await writeFile(log,stderr);const retained=await readFile(log,'utf8'),receipt=JSON.parse(retained);
  assert.equal(receipt.schema_version,1);assert.equal(receipt.stage,'task_parse');assert.equal(receipt.error_code,'invalid_input');
  assert.equal(receipt.task_input_sha256,createHash('sha256').update(bytes).digest('hex'));
  assert.match(receipt.task_id,/^[0-9a-f-]{36}$/);assert.equal(receipt.commit_state,null);
  assert.deepEqual(Object.keys(receipt).sort(),['schema_version','event_id','task_id','task_input_sha256','stage','error_code','failure_stage','diagnostic_persistence_stage','commit_state'].sort());
  assert.equal(retained.trim().split('\n').length,1);assert.ok(!retained.includes('SECRET_SENTINEL'));
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('coordinator CLI retains procedure validation failure receipt outside the state store and matches task identity',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'coordinator-admission-receipt-')),task=join(dir,'task.json'),procedure=join(dir,'procedure.json'),state=join(dir,'state.json'),log=join(dir,'receipt.jsonl');
 const taskBytes=Buffer.from('{ "seed":"diagnostic", "records":8, "pageSize":4, "category":"fire", "version":"v1" }\n');
 await writeFile(task,taskBytes);await writeFile(procedure,'{}');
 try{
  const {stdout,stderr}=await failedCommand([coordinatorScriptPath,state,task,procedure],log),receipt=JSON.parse(await readFile(log,'utf8')),result=JSON.parse(stdout);
  assert.equal(result.status,'failed');assert.equal(receipt.stage,'procedure_validation');assert.equal(receipt.task_id,result.taskId);
  assert.equal(receipt.task_input_sha256,createHash('sha256').update(taskBytes).digest('hex'));assert.equal(receipt.commit_state,null);
  assert.equal(stderr.trim().split('\n').length,1);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('receipt emitter rejects objects that spoof allowlisted stage or code strings',()=>{
 const spoof={toString:()=> 'state_save'} as unknown as string;
 const receipt=failureReceipt({stage:spoof,errorCode:spoof,failureStage:spoof,diagnosticPersistenceStage:spoof,taskId:'--------------------not-a-uuid------',taskInputSha256:'SECRET'} as unknown as DiagnosticContext);
 assert.equal(receipt.stage,'coordinator');assert.equal(receipt.error_code,'internal_error');assert.equal(receipt.failure_stage,null);assert.equal(receipt.diagnostic_persistence_stage,null);assert.equal(receipt.task_id,null);assert.equal(receipt.task_input_sha256,null);
});

test('coordinator CLI emits matching refusal receipt and rejects oversized task before parsing',async()=>{
 const dir=await mkdtemp(join(tmpdir(),'coordinator-refusal-receipt-')),state=join(dir,'state.json'),taskA=join(dir,'task-a.json'),taskB=join(dir,'task-b.json'),large=join(dir,'large.json');
 try{
  await writeFile(taskA,JSON.stringify({seed:'first',records:8,pageSize:4,category:'fire',version:'v1'}));
  const first=await execFileAsync(process.execPath,[coordinatorScriptPath,state,taskA],{timeout:30000}),saved=JSON.parse(first.stdout);
  await writeFile(taskB,JSON.stringify({seed:'second',records:8,pageSize:4,category:'fire',version:'v2',reuseCapsuleDigest:saved.capsuleDigest}));
  const refused=await failedCommand([coordinatorScriptPath,state,taskB],join(dir,'refused.jsonl')),refusal=JSON.parse(await readFile(join(dir,'refused.jsonl'),'utf8')),refusedResult=JSON.parse(refused.stdout);
  assert.equal(refusedResult.status,'refused');assert.equal(refusal.stage,'refusal');assert.equal(refusal.task_id,refusedResult.taskId);
  await writeFile(large,Buffer.alloc(2*1024*1024+1,0x20));const oversized=await failedCommand([coordinatorScriptPath,join(dir,'large-state.json'),large],join(dir,'large.jsonl')),largeReceipt=JSON.parse(await readFile(join(dir,'large.jsonl'),'utf8'));
  assert.equal(largeReceipt.stage,'task_read');assert.equal(largeReceipt.error_code,'input_unavailable');assert.equal(largeReceipt.task_input_sha256,null);assert.equal(oversized.stdout,'');
 }finally{await rm(dir,{recursive:true,force:true});}
});
