import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,rm,access} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import {inventoryProcedure} from '../src/runtime.mts';

const script=fileURLToPath(new URL('../scripts/live.mts',import.meta.url));
const noNetwork='data:text/javascript,globalThis.fetch=()=>{throw new Error("NETWORK_FORBIDDEN")};';
for(const [name,answer,phase] of [
 ['malformed JSON','{"steps":[{"op":"call"}', 'parse_and_validate'],
 ['invalid DSL',JSON.stringify({steps:[{op:'shell.exec'}]}),'parse_and_validate'],
 ['wrong result',JSON.stringify({steps:[{op:'return',value:{literal:[]}}]}),'execution_and_verification'],
 ['valid procedure',JSON.stringify(inventoryProcedure(20)),null],
] as const){
 test(`offline delivered evaluation retains ${name} without a purchase`,async()=>{
  const directory=await mkdtemp(join(tmpdir(),'collective-live-evaluation-'));
  try{
   const operation={id:'delivered-1',requestHash:'a'.repeat(64),reserved:300000,state:'delivered',created_at:new Date().toISOString(),jobId:'job-1',http_status:200,response:{status:'complete',answer,costUsd:null}};
   const journal=JSON.stringify({'delivered-1':operation});await writeFile(join(directory,'operations.json'),journal);
   const run=()=>promisify(execFile)(process.execPath,['--import',noNetwork,script,'evaluate','delivered-1',directory,'300000'],{env:{...process.env,TELEGRAPH_API_KEY:''},timeout:15000});
   if(phase){
    await assert.rejects(run(),(error:unknown)=>{assert.equal((error as {code:number}).code,1);assert.match((error as {stdout:string}).stdout,/"status":"rejected"/);return true;});
    const file=join(directory,'delivered-1-rejected.json'),bytes=await readFile(file,'utf8'),rejection=JSON.parse(bytes);
    assert.equal(rejection.phase,phase);assert.equal(rejection.provider_evidence.job_id,'job-1');assert.equal(rejection.provider_evidence.reported_cost_usd,null);
    assert.equal(rejection.answer_sha256,createHash('sha256').update(answer).digest('hex'));
    assert.equal(rejection.connector_calls,phase==='parse_and_validate'?0:null);assert.equal(rejection.purchase_repeated,false);
    await assert.rejects(access(join(directory,'delivered-1-verified.json')));
    await assert.rejects(run());assert.equal(await readFile(file,'utf8'),bytes,'existing rejection evidence is not overwritten');
   }else{
    await run();const report=JSON.parse(await readFile(join(directory,'delivered-1-verified.json'),'utf8'));
    assert.ok(Object.values(report.checks).every(value=>value===true));
    await assert.rejects(access(join(directory,'delivered-1-rejected.json')));
   }
   assert.equal(await readFile(join(directory,'operations.json'),'utf8'),journal,'offline evaluation never changes delivery or financial state');
  }finally{await rm(directory,{recursive:true,force:true});}
 });
}
