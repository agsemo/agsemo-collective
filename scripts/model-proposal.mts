import {procedureSchema} from '../src/procedure-schema.mts';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {publicProcedurePrompt,parseProposal} from '../src/proposal.mts';
import {createInventoryFixture,executeProcedure,inventoryRegistry,verifyInventoryResult} from '../src/runtime.mts';
import {runDemo} from '../src/demo.mts';
import {isRecord} from '../src/wire.mts';
const directory=process.argv[2];if(!directory)throw Error('Usage: node scripts/model-proposal.mts OUTPUT_DIR');
const output=resolve(directory);await mkdir(output,{recursive:false});
const model=process.env.COLLECTIVE_LOCAL_MODEL??'qwen2.5-coder:7b';
const prompt=publicProcedurePrompt()+' Task: export every full inventory record whose category equals input.category, without losses or duplicates, for a snapshot-stable API with unknown page count and opaque cursors';
const tags:unknown=await (await fetch('http://127.0.0.1:11434/api/tags')).json();
if(!isRecord(tags)||!Array.isArray(tags.models))throw Error('Local model catalog unavailable');
const selected=tags.models.find(m=>isRecord(m)&&m.name===model);if(!isRecord(selected)||typeof selected.digest!=='string')throw Error('Model not installed');
const formatMode=process.env.COLLECTIVE_GENERATION_FORMAT??'schema';
if(!['schema','json'].includes(formatMode))throw Error('COLLECTIVE_GENERATION_FORMAT must be schema or json');
const thinkingMode=process.env.COLLECTIVE_MODEL_THINKING;
if(thinkingMode!==undefined&&!['true','false'].includes(thinkingMode))throw Error('COLLECTIVE_MODEL_THINKING must be true or false');
const attempts=[];
let currentPrompt=prompt;
let proposal:ReturnType<typeof parseProposal>|undefined;
// Feedback uses only author data; transfer data is never part of repair feedback.
const authorRows=Array.from({length:11},(_,i)=>({id:`author-${i}`,category:i%3===0?'water':'fire',value:(i*17)%43}));
for(let attempt=1;attempt<=3;attempt++) {
 const request={model,...(thinkingMode===undefined?{}:{think:thinkingMode==='true'}),prompt:currentPrompt,format:formatMode==='schema'?procedureSchema:'json',stream:false,options:{temperature:0,seed:42,num_predict:2048,num_ctx:4096}};
 const attemptDirectory=join(output,`attempt-${attempt}`);await mkdir(attemptDirectory,{recursive:true});
 await writeFile(join(attemptDirectory,'request.json'),JSON.stringify({request,model_digest:selected.digest,prompt_hash:createHash('sha256').update(currentPrompt).digest('hex')},null,2));
 let body:unknown;
 try {
  const response=await fetch('http://127.0.0.1:11434/api/generate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(240000)});
  const raw=await response.text();await writeFile(join(attemptDirectory,'response.txt'),raw);
  body=JSON.parse(raw);await writeFile(join(attemptDirectory,'response.json'),JSON.stringify(body,null,2));
  if(!response.ok||!isRecord(body)||body.done!==true)throw Error(`Local generation did not complete (HTTP ${response.status})`);
 }catch(error){
  const failure={attempt,stage:'generation',error:error instanceof Error?error.message:'Unknown generation failure',usage:'unknown',telegraph_payment:'not_attempted'};
  await writeFile(join(output,'failure.json'),JSON.stringify({...failure,completed_attempts:attempts},null,2));
  throw error;
 }
 if(!isRecord(body))throw Error('Invalid generation response');
 let failure:string|undefined;
 try {
  const candidate=parseProposal(body.response);
  const executed=await executeProcedure({capsule:candidate,input:{category:'fire'},registry:inventoryRegistry(createInventoryFixture({items:authorRows,pageSize:3}))});
  const checked=verifyInventoryResult({result:{category:'fire',records:executed.result},sourceItems:authorRows,category:'fire'});
  if(!checked.passed)throw Error('Author output does not contain exactly the requested full records');
  proposal=candidate;
 }catch(error){failure=error instanceof Error?error.message:'Unknown failure';}
 attempts.push({attempt,prompt_tokens:body.prompt_eval_count,completion_tokens:body.eval_count,duration_ns:body.total_duration,author_passed:proposal!==undefined,error:failure??null});
 await writeFile(join(output,'attempts.json'),JSON.stringify(attempts,null,2));
 console.log(JSON.stringify(attempts.at(-1)));
 if(proposal)break;
 currentPrompt=prompt+'\nYour previous proposal:\n'+String(body.response)+'\nAuthor runtime rejected it: '+failure+'. Correct your proposal using the documented contracts. Return the complete JSON object.';
}
if(!proposal){await writeFile(join(output,'failure.json'),JSON.stringify({model,error:'Author repair budget exhausted',attempts,telegraph_payment:'not_attempted'},null,2));throw Error('Author repair budget exhausted');}
// Freeze the accepted procedure before evaluating transfer; never retry on transfer errors.
await writeFile(join(output,'proposal.json'),JSON.stringify(proposal,null,2));
try {
 const report=await runDemo({proposal});
 await writeFile(join(output,'verified.json'),JSON.stringify({...report,generator:{kind:'local-model',model,digest:selected.digest,attempts}},null,2));
 console.log(JSON.stringify({model,checks:report.checks,output}));
}catch(error){
 await writeFile(join(output,'failure.json'),JSON.stringify({model,stage:'frozen-transfer',error:error instanceof Error?error.message:'Unknown failure',telegraph_payment:'not_attempted'},null,2));
 throw error;
}
