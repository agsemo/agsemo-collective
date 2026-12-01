import {createHash} from 'node:crypto';
import {mkdir,readFile,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {publicProcedurePrompt,parseProposal} from './proposal.mts';
import {contractDocument} from './inventory-api.mts';
import {generateHeldOutTasks} from './evaluation.mts';
import {createInventoryFixture,inventoryRegistry,executeProcedure,verifyInventoryResult,type Json,type Limits} from './runtime.mts';
import {runDemo} from './demo.mts';
import {isRecord} from './wire.mts';

const execFileAsync=promisify(execFile),API='http://127.0.0.1:11434',MAX_RESPONSE=8*1024*1024;
const LIMITS:Limits={maxToolCalls:1000,maxSteps:1000,maxItems:1000,maxBytes:1_048_576,maxDepth:8};
const CONTRACT=JSON.stringify(contractDocument('v1'));
type Arm='no_capsule'|'with_capsule';
type Task=ReturnType<typeof generateHeldOutTasks>[number];
type ChatRequest={model:string;messages:Array<{role:'system'|'user';content:string}>;format:'json';stream:false;options:{temperature:0;seed:number;num_predict:1536;num_ctx:8192}};
type ArmResult={state:string;success:boolean;connector_calls:number;http_status:number|null;done:boolean|null;error:string|null;verification_reason:string|null;procedure_sha256:string|null;request_sha256:string;response_model:string|null;identity_valid:boolean|null;prompt_eval_count:number|null;eval_count:number|null;total_duration_ns:number|null;load_duration_ns:number|null;wall_ms:number|null};
const execStates=new Set(['evaluated','failed_verification','execution_failed','procedure_rejected','http_error']);
const digest=(value:unknown):string=>createHash('sha256').update(typeof value==='string'?value:JSON.stringify(value)).digest('hex');
const usage=(body:unknown,key:string):number|null=>isRecord(body)&&Number.isSafeInteger(body[key])&&Number(body[key])>=0?Number(body[key]):null;
async function writeJson(path:string,value:unknown,overwrite=false):Promise<void>{await writeFile(path,JSON.stringify(value,null,2)+'\n',overwrite?{}:{flag:'wx'});}

function taskPrompt(task:Pick<Task,'category'>):string{return `Task: export every full inventory record whose category is ${task.category}, without losses or duplicates, for a snapshot-stable API with unknown page count and opaque cursors\nPublic API contract: ${CONTRACT}\nReturn a complete procedure as JSON`;}
export function buildPairRequests({task,procedure,model,pairIndex}:{task:Pick<Task,'category'>;procedure:unknown;model:string;pairIndex:number}):Record<Arm,ChatRequest>{
 if(!Number.isSafeInteger(pairIndex)||pairIndex<0)throw Error('Invalid pair index');
 const common={model,format:'json' as const,stream:false as const,options:{temperature:0 as const,seed:42+pairIndex,num_predict:1536 as const,num_ctx:8192 as const}};
 const system=publicProcedurePrompt(),base=taskPrompt(task);
 return {no_capsule:{...common,messages:[{role:'system',content:system},{role:'user',content:base}]},with_capsule:{...common,messages:[{role:'system',content:system},{role:'user',content:`${base}\nVerified procedure context (use only if applicable): ${JSON.stringify(procedure)}`}]}};
}

export interface PairPilotOptions{output:string;count?:number;model?:string;fetcher?:typeof fetch;now?:()=>Date;onProgress?:(event:Record<string,unknown>)=>void}

export async function runModelPairPilot(options:PairPilotOptions):Promise<Record<string,unknown>>{
 const count=options.count??3,model=options.model??'qwen2.5-coder:7b',fetcher=options.fetcher??fetch;
 if(!Number.isSafeInteger(count)||count<1||count>30)throw Error('Pair count must be between 1 and 30');
 if(!/^[a-zA-Z0-9._:/-]{1,160}$/.test(model))throw Error('Invalid local model name');
 const output=resolve(options.output);await mkdir(output,{recursive:false});
 const fixtureBytes=await readFile(new URL('../examples/model-procedure.json',import.meta.url));
 const procedure=parseProposal(fixtureBytes.toString('utf8')),fixtureHash=digest(fixtureBytes.toString('utf8'));
 const authorStarted=performance.now(),authorCheck=await runDemo({proposal:procedure}),authorHarnessDurationMs=performance.now()-authorStarted;
 if(Object.values(authorCheck.checks).some(result=>result!==true))throw Error('Supplied procedure failed its author transfer gates');
 await writeFile(join(output,'frozen-procedure.json'),fixtureBytes,{flag:'wx'});
 await writeJson(join(output,'author-check.json'),{kind:'native-agent-supplied-procedure',sha256:fixtureHash,harness_duration_ms:authorHarnessDurationMs,original_model_generation_tokens:null,original_model_generation_cost_usd:null,report:authorCheck,limitations:['Original model generation cost and token usage were not recorded','This is a fixed public procedure, not generation evidence for the paired recipient pilot']});
 const getTags=async()=>{
  const response=await fetcher(API+'/api/tags',{signal:AbortSignal.timeout(10000)}),raw=await response.text();
  if(Buffer.byteLength(raw)>MAX_RESPONSE)throw Error('Local model catalog response too large');
  const value:unknown=JSON.parse(raw);if(!response.ok||!isRecord(value)||!Array.isArray(value.models))throw Error('Local model catalog unavailable');
  const selected=value.models.find(item=>isRecord(item)&&item.name===model);
  if(!isRecord(selected)||typeof selected.digest!=='string')throw Error('Selected local model is not installed');
  return {digest:selected.digest,name:typeof selected.model==='string'?selected.model:model};
 };
 let initialTags:{digest:string;name:string};
 try{initialTags=await getTags();}catch(error){await writeJson(join(output,'report.json'),{schema_version:1,status:'failed_before_generation',model,procedure_sha256:fixtureHash,error:error instanceof Error?error.message:'Catalog failed',pairs_completed:0,limitations:['No paid service was called']});throw error;}
 const repository=new URL('../',import.meta.url);
 const sourceRevision=await execFileAsync('git',['rev-parse','HEAD'],{cwd:repository}).then(result=>result.stdout.trim()).catch(()=>null);
 const sourceWorktreeClean=await execFileAsync('git',['status','--porcelain'],{cwd:repository}).then(result=>result.stdout.trim()==='').catch(()=>null);
 const tasks=generateHeldOutTasks(count),pairs:Array<Record<string,unknown>>=[];
 const report:Record<string,unknown>={schema_version:1,status:'running',created_at:(options.now??(()=>new Date()))().toISOString(),source_revision:sourceRevision,source_worktree_clean:sourceWorktreeClean,node_version:process.version,endpoint:API,model,model_digest:initialTags.digest,model_server_name:initialTags.name,procedure_sha256:fixtureHash,seed_policy:'42 + pair index',execution_limits:LIMITS,pairs_requested:count,pairs_attempted:0,pairs_completed:0,pairs,usage:{by_arm:{no_capsule:{prompt_tokens:null,completion_tokens:null,provider_duration_ns:null,observed_prompt_tokens_lower_bound:0,observed_completion_tokens_lower_bound:0,all_usage_reported:true},with_capsule:{prompt_tokens:null,completion_tokens:null,provider_duration_ns:null,observed_prompt_tokens_lower_bound:0,observed_completion_tokens_lower_bound:0,all_usage_reported:true}}},summary:{denominator:0,without_capsule_successes:null,with_capsule_successes:null,without_capsule_connector_calls:null,with_capsule_connector_calls:null,paired_success_delta:null,negative_transfer_rate:null,monetary_cost_usd:null,cold_cost:null,amortized_cost:null},limitations:['One task family: public deterministic cursor-pagination fixtures','Same local operator, one stochastic response per arm and task','The with-capsule arm uses a fixed native-agent-supplied public procedure, its original author cost and tokens are unknown','The author harness duration is recorded separately and is not model-generation cost','Measures warm recipient inference only, not total acquisition or monetary savings','Ollama-reported identity and token counts are local metadata, not independent identity or billing evidence','No Telegraph request or purchase was made']};
 const save=()=>writeJson(join(output,'report.json'),report,true);await save();
 let stopReason:string|null=null;
 for(let index=0;index<tasks.length&&stopReason===null;index++){
  const task=tasks[index]!,requests=buildPairRequests({task,procedure,model,pairIndex:index}),order:Arm[]=index%2===0?['no_capsule','with_capsule']:['with_capsule','no_capsule'];
  const arms:Partial<Record<Arm,ArmResult>>={};
  const pair:Record<string,unknown>={index,task_id:task.id,category:task.category,task_digest:digest(task),order,arms};pairs.push(pair);report.pairs_attempted=Number(report.pairs_attempted)+1;
  for(const arm of order){
   const request=requests[arm],requestHash=digest(request),armDir=join(output,`pair-${String(index+1).padStart(2,'0')}-${arm}`);await mkdir(armDir);
   await writeJson(join(armDir,'request.json'),{arm,pair_index:index,task_id:task.id,task_sha256:digest(task),model,model_digest:initialTags.digest,endpoint:'/api/chat',request,request_sha256:requestHash,procedure_context_sha256:arm==='with_capsule'?fixtureHash:null,source_rows_provided:false,oracle_provided:false,repair_attempts:0});
   const result:ArmResult={state:'request_failed_unknown',success:false,connector_calls:0,http_status:null,done:null,error:null,verification_reason:null,procedure_sha256:null,request_sha256:requestHash,response_model:null,identity_valid:null,prompt_eval_count:null,eval_count:null,total_duration_ns:null,load_duration_ns:null,wall_ms:null};
   const started=performance.now(),controller=new AbortController();let timedOut=false;
   const timer=setTimeout(()=>{timedOut=true;controller.abort();},120000);
   try{
    const response=await fetcher(API+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:controller.signal});
    const raw=await response.text();result.wall_ms=performance.now()-started;result.http_status=response.status;
    await writeFile(join(armDir,'response.txt'),raw,{flag:'wx'});
    if(Buffer.byteLength(raw)>MAX_RESPONSE){result.state='response_too_large_unknown';result.error='Response exceeded 8 MiB';stopReason='uncertain_response';}
    else{
     let body:unknown;try{body=JSON.parse(raw);}catch{result.state='invalid_response_json_unknown';result.error='Response body was not valid JSON';stopReason='uncertain_response';body=undefined;}
     if(body!==undefined){await writeJson(join(armDir,'response.json'),body);
      if(isRecord(body)){result.done=body.done===true;result.prompt_eval_count=usage(body,'prompt_eval_count');result.eval_count=usage(body,'eval_count');result.total_duration_ns=usage(body,'total_duration');result.load_duration_ns=usage(body,'load_duration');result.response_model=typeof body.model==='string'?body.model:null;}
      if(!isRecord(body)||body.done!==true){result.state='incomplete_unknown';result.error='Response did not report done=true';stopReason='uncertain_completion';}
      else if(!response.ok){result.state='http_error';result.error=`Local model returned HTTP ${response.status}`;}
      else if(result.response_model!==model&&result.response_model!==initialTags.name){result.state='model_identity_mismatch';result.identity_valid=false;result.error='Response model does not match the selected local model';stopReason='model_identity_mismatch';}
      else{
       result.identity_valid=true;
       const answer=isRecord(body.message)?body.message.content:undefined;
       let candidate;try{candidate=parseProposal(answer);}catch(error){result.state='procedure_rejected';result.error=error instanceof Error?error.message:'Procedure rejected';candidate=undefined;}
       if(candidate){
        result.procedure_sha256=digest(candidate);let calls=0;
        const connectors=inventoryRegistry(createInventoryFixture({items:task.items,pageSize:task.pageSize}));
        const metered=Object.fromEntries(Object.entries(connectors).map(([name,fn])=>[name,async(params:Json)=>{if(calls>=LIMITS.maxToolCalls)throw Error('Tool-call budget exceeded');calls++;return fn(params);} ]));
        try{const execution=await executeProcedure({capsule:candidate,input:{category:task.category},registry:metered,limits:LIMITS});const checked=verifyInventoryResult({result:{category:task.category,records:execution.result},sourceItems:task.items,category:task.category});result.state=checked.passed?'evaluated':'failed_verification';result.success=checked.passed;result.connector_calls=calls;result.verification_reason=checked.reason??null;}
        catch(error){result.state='execution_failed';result.error=error instanceof Error?error.message:'Execution failed';result.connector_calls=calls;}
       }
      }
     }
    }
   }catch(error){result.wall_ms=performance.now()-started;if(timedOut){result.state='timed_out_unknown';result.error='Request timed out, server completion is unknown';result.prompt_eval_count=null;result.eval_count=null;result.total_duration_ns=null;result.load_duration_ns=null;stopReason='uncertain_completion';}else{result.state='request_failed_unknown';result.error=error instanceof Error?error.message:'Request failed';stopReason='uncertain_transport';}}
   finally{clearTimeout(timer);}
   arms[arm]=result;await writeJson(join(armDir,'result.json'),result);
   const usageArm=((report.usage as Record<string,unknown>).by_arm as Record<Arm,Record<string,unknown>>)[arm];
   const reported=result.prompt_eval_count!==null&&result.eval_count!==null&&result.total_duration_ns!==null;
   if(!reported)usageArm.all_usage_reported=false;
   else{usageArm.prompt_tokens=Number(usageArm.prompt_tokens??0)+result.prompt_eval_count!;usageArm.completion_tokens=Number(usageArm.completion_tokens??0)+result.eval_count!;usageArm.provider_duration_ns=Number(usageArm.provider_duration_ns??0)+result.total_duration_ns!;}
   usageArm.observed_prompt_tokens_lower_bound=Number(usageArm.observed_prompt_tokens_lower_bound)+Number(result.prompt_eval_count??0);
   usageArm.observed_completion_tokens_lower_bound=Number(usageArm.observed_completion_tokens_lower_bound)+Number(result.eval_count??0);
   if(!usageArm.all_usage_reported){usageArm.prompt_tokens=null;usageArm.completion_tokens=null;usageArm.provider_duration_ns=null;}
   await save();options.onProgress?.({kind:'model-pair-arm',pair:index+1,arm,state:result.state,prompt_eval_count:result.prompt_eval_count,eval_count:result.eval_count,wall_ms:result.wall_ms});
   if(stopReason)break;
  }
  const pairComplete=order.every(arm=>arms[arm]&&execStates.has(arms[arm]!.state));
  if(pairComplete)report.pairs_completed=Number(report.pairs_completed)+1;
  await save();
 }
 let tagsAfter:{digest:string;name:string}|null=null;try{tagsAfter=await getTags();}catch{}
 report.model_digest_after=tagsAfter?.digest??null;report.model_digest_unchanged=tagsAfter?.digest===initialTags.digest;
 const completed=pairs.filter(pair=>{const arms=pair.arms as Partial<Record<Arm,ArmResult>>;return execStates.has(arms.no_capsule?.state??'')&&execStates.has(arms.with_capsule?.state??'')&&arms.no_capsule?.identity_valid===true&&arms.with_capsule?.identity_valid===true;});
 const success=(arm:Arm)=>completed.filter(pair=>((pair.arms as Record<Arm,ArmResult>)[arm]).success).length;
 const connectorCalls=(arm:Arm)=>completed.reduce((sum,pair)=>sum+(pair.arms as Record<Arm,ArmResult>)[arm].connector_calls,0);
 report.summary={denominator:completed.length,without_capsule_successes:success('no_capsule'),with_capsule_successes:success('with_capsule'),without_capsule_connector_calls:connectorCalls('no_capsule'),with_capsule_connector_calls:connectorCalls('with_capsule'),paired_success_delta:completed.length?(success('with_capsule')-success('no_capsule'))/completed.length:null,negative_transfer_rate:completed.length?completed.filter(pair=>{const arms=pair.arms as Record<Arm,ArmResult>;return arms.no_capsule.success&&!arms.with_capsule.success;}).length/completed.length:null,monetary_cost_usd:null,cold_cost:null,amortized_cost:null};
 report.pairs_completed=completed.length;
 report.comparison_valid=completed.length===count&&stopReason===null&&report.model_digest_unchanged===true;
 report.stop_reason=stopReason;
 report.status=report.comparison_valid?'completed':report.model_digest_unchanged===true?(stopReason?`incomplete_${stopReason}`:'incomplete'):'invalidated_model_changed_or_unavailable';
 await save();return report;
}
