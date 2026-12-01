import {readFile,writeFile} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {parseProposal} from '../src/proposal.mts';
import {generateHeldOutTasks} from '../src/evaluation.mts';
import {createInventoryFixture,executeProcedure,inventoryRegistry,verifyInventoryResult,type Json} from '../src/runtime.mts';
const [source,destination]=process.argv.slice(2);
if(!source||!destination)throw Error('Usage: node scripts/transfer-suite.mts PROPOSAL.json REPORT.json');
const raw=await readFile(source,'utf8'),proposal=parseProposal(raw);
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const cases=[];
// The proposal is parsed once and never repaired against evaluation cases.
for(const task of generateHeldOutTasks()) {
 let calls=0;
 const api=inventoryRegistry(createInventoryFixture({items:task.items,pageSize:task.pageSize}));
 const registry=Object.fromEntries(Object.entries(api).map(([name,fn])=>[name,async(params:Json)=>{calls++;return fn(params);} ]));
 const started=performance.now();
 try {
  const output=await executeProcedure({capsule:proposal,input:{category:task.category},registry,limits:{maxToolCalls:1000,maxSteps:1000,maxItems:1000,maxBytes:1048576,maxDepth:8}});
  const verification=verifyInventoryResult({result:{category:task.category,records:output.result},sourceItems:task.items,category:task.category});
  cases.push({task_id:task.id,input_digest:digest(task),passed:verification.passed,calls,duration_ms:performance.now()-started,verification});
 }catch(error){cases.push({task_id:task.id,input_digest:digest(task),passed:false,calls,duration_ms:performance.now()-started,error:error instanceof Error?error.message:'Unknown failure'});}
}
const report={kind:'frozen-procedure-transfer-suite',created_at:new Date().toISOString(),procedure_digest:digest(proposal),task_family:'cursor-pagination',execution_limits:{maxToolCalls:1000,maxSteps:1000,maxItems:1000,maxBytes:1048576,maxDepth:8},cases,successes:cases.filter(c=>c.passed).length,total:cases.length,connector_calls:cases.reduce((sum,c)=>sum+c.calls,0),limitations:['Synthetic deterministic fixtures from a public generator','No baseline model run or measured learning benefit','Single task family','Acquisition costs excluded']};
await writeFile(destination,JSON.stringify(report,null,2),{flag:'wx'});
console.log(JSON.stringify({successes:report.successes,total:report.total,destination}));
