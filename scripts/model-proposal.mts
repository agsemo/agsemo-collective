import {procedureSchema} from '../src/procedure-schema.mts';
import {mkdir,writeFile,readFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {publicProcedurePrompt,parseProposal} from '../src/proposal.mts';
import {executeProcedure,verifyInventoryResult} from '../src/runtime.mts';
import {contractDocument,createInventoryService,registryFor} from '../src/inventory-api.mts';
import {runDemo} from '../src/demo.mts';
import {isRecord} from '../src/wire.mts';
const directory=process.argv[2];if(!directory)throw Error('Usage: node scripts/model-proposal.mts OUTPUT_DIR');
const output=resolve(directory);await mkdir(output,{recursive:false});
const model=process.env.COLLECTIVE_LOCAL_MODEL??'qwen2.5-coder:7b';
const task='Task: export every full inventory record whose category equals input.category, without losses or duplicates, for a snapshot-stable API with unknown page count and opaque cursors. Public API contract: '+JSON.stringify(contractDocument('v1'));
const prompt=publicProcedurePrompt()+'\n'+task;
const tags:unknown=await (await fetch('http://127.0.0.1:11434/api/tags')).json();
if(!isRecord(tags)||!Array.isArray(tags.models))throw Error('Local model catalog unavailable');
const selected=tags.models.find(m=>isRecord(m)&&m.name===model);if(!isRecord(selected)||typeof selected.digest!=='string')throw Error('Model not installed');
const formatMode=process.env.COLLECTIVE_GENERATION_FORMAT??'schema';
if(!['schema','json'].includes(formatMode))throw Error('COLLECTIVE_GENERATION_FORMAT must be schema or json');
const thinkingMode=process.env.COLLECTIVE_MODEL_THINKING;
if(thinkingMode!==undefined&&!['true','false'].includes(thinkingMode))throw Error('COLLECTIVE_MODEL_THINKING must be true or false');
const attemptBudget=Number(process.env.COLLECTIVE_AUTHOR_ATTEMPTS??3);
if(!Number.isSafeInteger(attemptBudget)||attemptBudget<1||attemptBudget>8)throw Error('Author attempt budget must be between 1 and 8');
const apiMode=process.env.COLLECTIVE_MODEL_API??'generate';
if(!['generate','chat'].includes(apiMode))throw Error('COLLECTIVE_MODEL_API must be generate or chat');
const implementationHashes=Object.fromEntries(await Promise.all(['scripts/model-proposal.mts','src/proposal.mts','src/procedure-schema.mts','src/runtime.mts','src/inventory-api.mts'].map(async path=>[path,createHash('sha256').update(await readFile(new URL('../'+path,import.meta.url))).digest('hex')])));
const attempts=[];
const repairHistory:Array<{role:string;content:string}>=[];
let currentPrompt=prompt;
let proposal:ReturnType<typeof parseProposal>|undefined;
// Feedback uses only author data; transfer data is never part of repair feedback.
const authorRows=Array.from({length:11},(_,i)=>({id:`author-${i}`,category:i%3===0?'water':'fire',value:(i*17)%43}));
for(let attempt=1;attempt<=attemptBudget;attempt++) {
 const messages=[{role:'system',content:publicProcedurePrompt()},{role:'user',content:task},...repairHistory];
 const request={model,...(thinkingMode===undefined?{}:{think:thinkingMode==='true'}),...(apiMode==='chat'?{messages}:{prompt:currentPrompt}),format:formatMode==='schema'?procedureSchema:'json',stream:false,options:{temperature:0,seed:42,num_predict:2048,num_ctx:8192}};
 const attemptDirectory=join(output,`attempt-${attempt}`);await mkdir(attemptDirectory,{recursive:true});
 await writeFile(join(attemptDirectory,'request.json'),JSON.stringify({request,endpoint:'/api/'+apiMode,author_attempt_budget:attemptBudget,implementation_hashes:implementationHashes,model_digest:selected.digest,prompt_hash:createHash('sha256').update(apiMode==='chat'?JSON.stringify(messages):currentPrompt).digest('hex')},null,2));
 let body:unknown;
 try {
  const response=await fetch('http://127.0.0.1:11434/api/'+apiMode,{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(240000)});
  const raw=await response.text();await writeFile(join(attemptDirectory,'response.txt'),raw);
  body=JSON.parse(raw);await writeFile(join(attemptDirectory,'response.json'),JSON.stringify(body,null,2));
  if(!response.ok||!isRecord(body)||body.done!==true)throw Error(`Local generation did not complete (HTTP ${response.status})`);
 }catch(error){
  const failure={attempt,stage:'generation',error:error instanceof Error?error.message:'Unknown generation failure',usage:'unknown',telegraph_payment:'not_attempted'};
  await writeFile(join(output,'failure.json'),JSON.stringify({...failure,completed_attempts:attempts},null,2));
  throw error;
 }
 if(!isRecord(body))throw Error('Invalid generation response');
 const answer=apiMode==='chat'?(isRecord(body.message)?body.message.content:undefined):body.response;
 let failure:string|undefined;
 const authorObservations:unknown[]=[];
 try {
  const candidate=parseProposal(answer);
  const checkReferences=(node:unknown):void=>{
   if(Array.isArray(node)){for(const child of node)checkReferences(child);return;}
   if(!isRecord(node))return;
   if(Array.isArray(node.ref)&&node.ref.some(segment=>typeof segment==='string'&&segment.includes('.')))throw Error('Reference path segments must be separate strings, not dotted names: '+JSON.stringify(node.ref));
   for(const [key,child] of Object.entries(node))if(key!=='literal')checkReferences(child);
  };
  checkReferences(candidate);
  if(candidate.steps.at(-1)?.op!=='return')throw Error('Missing final top-level return operation: every complete procedure must return its result');
  const executed=await executeProcedure({capsule:candidate,input:{category:'fire'},registry:registryFor(createInventoryService({version:'v1',items:authorRows,pageSize:3})),onEvent:event=>{if(authorObservations.length>=30)return;if(event.type==='call'){authorObservations.push({operation:event.operation_id,params:event.params,result:event.operation_id==='inventory.list'&&isRecord(event.result)?{record_count:Array.isArray(event.result.data)?event.result.data.length:null,next_cursor:event.result.next_cursor}:{record_count:Array.isArray(event.result)?event.result.length:null}});}else if(event.type==='loop')authorObservations.push({loop_iterations:event.iterations,exhausted:event.exhausted});}});
  const checked=verifyInventoryResult({result:{category:'fire',records:executed.result},sourceItems:authorRows,category:'fire'});
  if(!checked.passed)throw Error(`Author verification failed (${checked.reason}): expected ${authorRows.filter(row=>row.category==='fire').length} full records, returned ${Array.isArray(executed.result)?executed.result.length:'non-array'}; connector calls: ${executed.trace.calls}`);
  proposal=candidate;
 }catch(error){failure=error instanceof Error?error.message:'Unknown failure';}
 await writeFile(join(attemptDirectory,'author-observations.json'),JSON.stringify(authorObservations,null,2));
 if(failure&&authorObservations.length)failure+='; author execution observations: '+JSON.stringify(authorObservations);
 attempts.push({attempt,prompt_tokens:body.prompt_eval_count,completion_tokens:body.eval_count,duration_ns:body.total_duration,author_passed:proposal!==undefined,error:failure??null});
 await writeFile(join(output,'attempts.json'),JSON.stringify(attempts,null,2));
 console.log(JSON.stringify(attempts.at(-1)));
 if(proposal)break;
 repairHistory.push({role:'assistant',content:typeof answer==='string'?answer:''},{role:'user',content:'Author runtime rejected that procedure: '+failure+'. Correct it using the documented contracts, preserve corrections from earlier attempts and return the complete JSON object including the final return operation.'});
 currentPrompt=prompt+'\nYour previous proposal:\n'+String(answer)+'\nAuthor runtime rejected it: '+failure+'. Correct your proposal using the documented contracts. Return the complete JSON object.';
}
if(!proposal){await writeFile(join(output,'failure.json'),JSON.stringify({model,error:'Author repair budget exhausted',attempts,telegraph_payment:'not_attempted'},null,2));throw Error('Author repair budget exhausted');}
// Freeze the accepted procedure before evaluating transfer; never retry on transfer errors.
await writeFile(join(output,'proposal.json'),JSON.stringify(proposal,null,2));
try {
 const report=await runDemo({proposal});
 await writeFile(join(output,'transfer.json'),JSON.stringify(report,null,2));
 if(Object.values(report.checks).some(passed=>passed!==true))throw Error('Frozen transfer or rejection gate failed');
 await writeFile(join(output,'verified.json'),JSON.stringify({...report,generator:{kind:'local-model',model,digest:selected.digest,attempts}},null,2));
 console.log(JSON.stringify({model,checks:report.checks,output}));
}catch(error){
 await writeFile(join(output,'failure.json'),JSON.stringify({model,stage:'frozen-transfer',error:error instanceof Error?error.message:'Unknown failure',telegraph_payment:'not_attempted'},null,2));
 throw error;
}
