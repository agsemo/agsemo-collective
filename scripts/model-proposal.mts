import {procedureSchema} from '../src/procedure-schema.mts';
import {mkdir,writeFile} from 'node:fs/promises';
import {resolve,join} from 'node:path';
import {createHash} from 'node:crypto';
import {publicProcedurePrompt,parseProposal} from '../src/proposal.mts';
import {runDemo} from '../src/demo.mts';
import {isRecord} from '../src/wire.mts';
const directory=process.argv[2];if(!directory)throw Error('Usage: node scripts/model-proposal.mts OUTPUT_DIR');
const output=resolve(directory);await mkdir(output,{recursive:true});
const model=process.env.COLLECTIVE_LOCAL_MODEL??'qwen2.5-coder:7b';
const prompt=publicProcedurePrompt()+' Task: export every full inventory record whose category equals input.category, without losses or duplicates, for a snapshot-stable API with unknown page count and opaque cursors';
const tags:unknown=await (await fetch('http://127.0.0.1:11434/api/tags')).json();
if(!isRecord(tags)||!Array.isArray(tags.models))throw Error('Local model catalog unavailable');
const selected=tags.models.find(m=>isRecord(m)&&m.name===model);if(!isRecord(selected)||typeof selected.digest!=='string')throw Error('Model not installed');
const request={model,prompt,format:procedureSchema,stream:false,options:{temperature:0,seed:42,num_predict:2048,num_ctx:4096}};
await writeFile(join(output,'request.json'),JSON.stringify({request,model_digest:selected.digest,prompt_hash:createHash('sha256').update(prompt).digest('hex')},null,2));
const response=await fetch('http://127.0.0.1:11434/api/generate',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:AbortSignal.timeout(240000)});
const body:unknown=await response.json();await writeFile(join(output,'response.json'),JSON.stringify(body,null,2));
if(!response.ok||!isRecord(body)||body.done!==true)throw Error('Local generation did not complete');
try {
 const proposal=parseProposal(body.response);
 const report=await runDemo({proposal});
 await writeFile(join(output,'verified.json'),JSON.stringify({...report,generator:{kind:'local-model',model,digest:selected.digest,prompt_tokens:body.prompt_eval_count,completion_tokens:body.eval_count,duration_ns:body.total_duration}},null,2));
 console.log(JSON.stringify({model,checks:report.checks,output}));
}catch(error){
 await writeFile(join(output,'failure.json'),JSON.stringify({model,error:error instanceof Error?error.message:'Unknown failure',telegraph_payment:'not_attempted'},null,2));
 throw error;
}
