import {createHash} from 'node:crypto';
import {mkdir,readFile,readdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {buildFamilyRequests,executeFamilyProposal,familyDefinition,generateFamilyTasks,type FamilyId,type FamilyTask} from './model-pair-families.mts';
import {parseProposal} from './proposal.mts';
import {isRecord} from './wire.mts';

const execFileAsync=promisify(execFile),API='http://127.0.0.1:11434',MAX_RESPONSE=8*1024*1024;
const MODEL_DIGEST='dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364';
const FROZEN_BASE_REVISION='52df87c70d99056464007727a23aa661bfa8e1a0';
type Arm='no_memory'|'text_memory'|'verified_capsule';
type Request={model:string;messages:Array<{role:'system'|'user';content:string}>;format:'json';stream:false;options:{temperature:0;seed:number;num_predict:1536;num_ctx:8192}};
const ARMS:Arm[]=['no_memory','text_memory','verified_capsule'];
const digest=(v:unknown)=>createHash('sha256').update(typeof v==='string'?v:JSON.stringify(v)).digest('hex');
const permutations:Arm[][]=[['no_memory','text_memory','verified_capsule'],['text_memory','verified_capsule','no_memory'],['verified_capsule','no_memory','text_memory'],['no_memory','verified_capsule','text_memory'],['verified_capsule','text_memory','no_memory'],['text_memory','no_memory','verified_capsule']];
const stopStates=new Set(['request_failed_unknown','timed_out_unknown','incomplete_unknown','response_too_large_unknown','invalid_response_json_unknown','model_identity_mismatch','evidence_write_failed_unknown','evidence_sink_unavailable_unknown','result_evidence_write_failed_unknown']);
type ArtifactWriter=(path:string,contents:string)=>Promise<void>;
async function writeJson(path:string,value:unknown,writer:ArtifactWriter){await writer(path,JSON.stringify(value,null,2)+'\n');}
function safeName(path:string){return path.replace(/[^a-zA-Z0-9._-]+/g,'-').replace(/^-+|-+$/g,'').slice(-80)||'artifact';}
function stderrFailure(path:string,error:unknown){process.stderr.write(`[model-pair] evidence sink failure for ${path}; comparison is invalid and a persisted fallback could not be guaranteed (${error instanceof Error?error.message:String(error)})\n`);}
async function writeFailureMarker(output:string,writer:ArtifactWriter,path:string,error:unknown,payload:unknown):Promise<boolean>{try{await writeJson(join(output,`evidence-failure-${safeName(path)}.json`),{status:'invalid_unknown',failed_path:path,error:error instanceof Error?error.message:String(error),preserved_payload:payload},writer);return true;}catch(markerError){stderrFailure(path,markerError);return false;}}

export function balancedArmOrder(index:number,familyIndex:number):Arm[]{if(!Number.isSafeInteger(index)||index<0||!Number.isSafeInteger(familyIndex)||familyIndex<0)throw Error('Invalid permutation index');const offset=(index+2*familyIndex)%permutations.length;return [...permutations[offset]!];}

export function parseFrozenHashes(protocolText:string):Record<string,string>{const entries=[...protocolText.matchAll(/`((?:src|test|scripts)\/[^`]+)` SHA-256 `([a-f0-9]{64})`/g)];const files=Object.fromEntries(entries.map(match=>[match[1]!,match[2]!]));if(Object.keys(files).length<5)throw Error('Preregistration is missing frozen source hashes');return files;}
export function verifyFrozenSnapshot({revision,status,files,protocolText,frozenFiles=parseFrozenHashes(protocolText)}:{revision:string|null;status:string;files:Record<string,string>;protocolText:string;frozenFiles?:Record<string,string>}):void{
 if(revision!==FROZEN_BASE_REVISION)throw Error('Base source revision differs from frozen preregistration');
 const allowed=new Set([...Object.keys(frozenFiles),'preregistration-v1.md','node_modules']);
 const observed=status.split('\n').filter(Boolean).map(line=>line.slice(3).trim()).sort(),expected=[...allowed].filter(p=>p!=='node_modules').sort();
 if(observed.some(p=>!allowed.has(p))||expected.some(p=>!observed.includes(p)))throw Error('Worktree dirty paths differ from frozen snapshot');
 for(const [path,sha]of Object.entries(frozenFiles)){if(files[path]!==sha)throw Error(`Frozen source hash mismatch: ${path}`);}
}

export interface MultiFamilyPilotOptions {output:string;protocolPath:string;protocolSha256:string;model?:string;fetcher?:typeof fetch;artifactWriter?:ArtifactWriter;now?:()=>Date;onProgress?:(event:Record<string,unknown>)=>void}

/** Execute one frozen local synthetic comparison. This never calls a paid endpoint. */
export async function runMultiFamilyPilot(options:MultiFamilyPilotOptions):Promise<Record<string,unknown>>{
 const model=options.model??'qwen2.5-coder:7b';if(model!=='qwen2.5-coder:7b')throw Error('Protocol pins qwen2.5-coder:7b');
 const fetcher=options.fetcher??fetch,writer=options.artifactWriter??(async(path,contents)=>{await writeFile(path,contents,{flag:'wx'});}),saveJson=(path:string,value:unknown)=>writeJson(path,value,writer),protocolBytes=await readFile(options.protocolPath),protocolHash=digest(protocolBytes.toString('utf8'));
 if(protocolHash!==options.protocolSha256)throw Error('Preregistration SHA-256 mismatch; refusing to generate holdouts or call model');
 const output=resolve(options.output);await mkdir(output,{recursive:false});
 const sourceRoot=resolve(new URL('..',import.meta.url).pathname),sourceRevision=await execFileAsync('git',['rev-parse','HEAD'],{cwd:sourceRoot}).then(r=>r.stdout.trim()).catch(()=>null),status=await execFileAsync('git',['status','--porcelain'],{cwd:sourceRoot}).then(r=>r.stdout),sourceDirty=status.trim()!=='';
 const frozenFiles=parseFrozenHashes(protocolBytes.toString('utf8')),sourceHashes:Record<string,string>={};for(const path of Object.keys(frozenFiles)){sourceHashes[path]=createHash('sha256').update(await readFile(join(sourceRoot,path))).digest('hex');}
 verifyFrozenSnapshot({revision:sourceRevision,status,files:sourceHashes,protocolText:protocolBytes.toString('utf8'),frozenFiles});
 const getTags=async()=>{const r=await fetcher(API+'/api/tags',{signal:AbortSignal.timeout(10000)}),raw=await r.text();if(Buffer.byteLength(raw)>MAX_RESPONSE)throw Error('Model catalog too large');const v:unknown=JSON.parse(raw);if(!r.ok||!isRecord(v)||!Array.isArray(v.models))throw Error('Local Ollama catalog unavailable');const selected=v.models.find(x=>isRecord(x)&&x.name===model);if(!isRecord(selected)||selected.digest!==MODEL_DIGEST)throw Error('Pinned model digest mismatch or model unavailable');return {digest:selected.digest,name:typeof selected.model==='string'?selected.model:model};};
 const initial=await getTags();
 // Holdouts are generated only after protocol hash and local model identity are frozen.
 const tasks=generateFamilyTasks(10,20261203),taskManifest=tasks.map(t=>({family:t.family,id:t.id,task_sha256:t.digest,oracle_sha256:digest(t.oracle),fixture_sha256:digest(t.fixture)}));
 const manifest={schema_version:1,protocol_sha256:protocolHash,source_revision:sourceRevision,source_dirty:sourceDirty,source_status:status.split('\n').filter(Boolean),source_sha256:sourceHashes,node_version:process.version,model,model_digest:initial.digest,task_seed:20261203,tasks:taskManifest};
 try{await saveJson(join(output,'manifest.json'),manifest);await writer(join(output,'preregistration.md'),protocolBytes.toString('utf8'));}
 catch(error){await writeFailureMarker(output,writer,'run-manifest',error,{source_revision:sourceRevision,source_sha256:sourceHashes,protocol_sha256:protocolHash});throw Error(`Pre-run evidence could not be stored; no model requests sent: ${String(error)}`);}
 const pairs:Array<Record<string,unknown>>=[],usage:Record<Arm,any>={no_memory:{prompt_tokens:0,completion_tokens:0,duration_ns:0,all_reported:true},text_memory:{prompt_tokens:0,completion_tokens:0,duration_ns:0,all_reported:true},verified_capsule:{prompt_tokens:0,completion_tokens:0,duration_ns:0,all_reported:true}};
 const report:Record<string,unknown>={schema_version:1,status:'running',created_at:(options.now??(()=>new Date()))().toISOString(),protocol_sha256:protocolHash,source_revision:sourceRevision,source_dirty:sourceDirty,source_status:status.split('\n').filter(Boolean),source_sha256:sourceHashes,node_version:process.version,model,model_digest:initial.digest,task_count:tasks.length,arms:ARMS,usage,pairs_requested:tasks.length,pairs_attempted:0,stop_reason:null};
 try{await saveJson(join(output,'report-start.json'),report);}catch(error){await writeFailureMarker(output,writer,'report-start.json',error,report);throw Error(`Pre-run report could not be stored; no model requests sent: ${String(error)}`);}
 let stopReason:string|null=null;const familyOrdinals:Record<FamilyId,number>={'cursor-pagination':0,'schema-transformation':0,'rate-limited-read':0};
 for(let index=0;index<tasks.length&&!stopReason;index++){
  const task=tasks[index]!,familyIndex=['cursor-pagination','schema-transformation','rate-limited-read'].indexOf(task.family),procedure=familyDefinition(task.family).procedure;
  const base=buildFamilyRequests({task,procedure,model,pairIndex:index}),requests:Record<Arm,Request>={no_memory:base.no_capsule,text_memory:base.text_memory,verified_capsule:base.verified_capsule};
  const ordinal=familyOrdinals[task.family]++,order=balancedArmOrder(ordinal,familyIndex),armResults:Record<string,unknown>={},pair={index,task_id:task.id,family:task.family,task_sha256:task.digest,order,arms:armResults};pairs.push(pair);report.pairs_attempted=index+1;
  for(const arm of order){
   const request=requests[arm],requestHash=digest(request),armName=`pair-${String(index+1).padStart(2,'0')}-${arm}`,dir=join(output,armName);await mkdir(dir);
   try{await saveJson(join(dir,'request.json'),{arm,index,task_id:task.id,family:task.family,task_sha256:task.digest,request_sha256:requestHash,request,fixture_provided:false,oracle_provided:false,retries:0});}
   catch(error){stopReason='request_evidence_write_failed';try{await saveJson(join(dir,'evidence-failure.json'),{state:'invalid_unknown',path:'request.json',message:error instanceof Error?error.message:'write failed'});}catch(markerError){stderrFailure('request.json',markerError);}break;}
   const result:Record<string,unknown>={state:'request_failed_unknown',success:false,connector_calls:0,request_sha256:requestHash,response_model:null,identity_valid:null,http_status:null,done:null,prompt_eval_count:null,eval_count:null,total_duration_ns:null,wall_ms:null,error:null,verification_reason:null};
   const controller=new AbortController();let timedOut=false;const started=performance.now(),timer=setTimeout(()=>{timedOut=true;controller.abort();},120000);
   try{
    const response=await fetcher(API+'/api/chat',{method:'POST',headers:{'content-type':'application/json'},body:JSON.stringify(request),signal:controller.signal}),raw=await response.text();result.wall_ms=performance.now()-started;result.http_status=response.status;
    try{await writer(join(dir,'response.txt'),raw);}catch(error){result.state='evidence_write_failed_unknown';result.error=error instanceof Error?error.message:'Response artifact write failed';stopReason='evidence_write_failed';try{await saveJson(join(dir,'evidence-failure.json'),{state:'invalid_unknown',path:'response.txt',message:result.error,request_sha256:requestHash,raw_response:raw});}catch(markerError){stderrFailure('response.txt',markerError);result.state='evidence_sink_unavailable_unknown';result.error=`Response and fallback evidence writes failed: ${String(markerError)}`;stopReason='evidence_sink_unavailable';}}
    if(result.state==='evidence_write_failed_unknown'||result.state==='evidence_sink_unavailable_unknown'){}
    else if(!response.ok){result.state='http_error';result.error=`Local model returned HTTP ${response.status}`;let errorBody:unknown;try{errorBody=JSON.parse(raw);}catch{/* Raw HTTP error response remains preserved. */}if(isRecord(errorBody)){await saveJson(join(dir,'response.json'),errorBody);result.response_model=typeof errorBody.model==='string'?errorBody.model:null;result.identity_valid=result.response_model===model||result.response_model===initial.name;result.prompt_eval_count=Number.isSafeInteger(errorBody.prompt_eval_count)?errorBody.prompt_eval_count:null;result.eval_count=Number.isSafeInteger(errorBody.eval_count)?errorBody.eval_count:null;result.total_duration_ns=Number.isSafeInteger(errorBody.total_duration)?errorBody.total_duration:null;}}
    else if(Buffer.byteLength(raw)>MAX_RESPONSE){result.state='response_too_large_unknown';stopReason='uncertain_response';}
    else {let body:unknown;try{body=JSON.parse(raw);}catch{body=null;result.state='invalid_response_json_unknown';stopReason='uncertain_response';}
     if(body!==null){await saveJson(join(dir,'response.json'),body);
      if(isRecord(body)){result.done=body.done===true;result.response_model=typeof body.model==='string'?body.model:null;result.prompt_eval_count=Number.isSafeInteger(body.prompt_eval_count)?body.prompt_eval_count:null;result.eval_count=Number.isSafeInteger(body.eval_count)?body.eval_count:null;result.total_duration_ns=Number.isSafeInteger(body.total_duration)?body.total_duration:null;}
      if(!isRecord(body)||body.done!==true){result.state='incomplete_unknown';stopReason='uncertain_completion';}
      else if(result.response_model!==model&&result.response_model!==initial.name){result.state='model_identity_mismatch';result.identity_valid=false;stopReason='model_identity_mismatch';}
      else {result.identity_valid=true;let proposal:unknown;
       const answer=isRecord(body.message)?body.message.content:undefined;
       try{proposal=parseProposal(answer);}catch(error){result.state='procedure_rejected';result.error=error instanceof Error?error.message:'Procedure rejected';proposal=null;}
       if(proposal!==null){try {const verified=await executeFamilyProposal(task,proposal,()=>result.connector_calls=Number(result.connector_calls)+1);result.state=verified.success?'evaluated':'failed_verification';result.success=verified.success;result.verification_reason=verified.reason;}
        catch(error){result.state='execution_failed';result.error=error instanceof Error?error.message:'Execution failed';}}
      }
     }
    }
   }catch(error){result.wall_ms=performance.now()-started;result.error=error instanceof Error?error.message:'Request failed';if(timedOut){result.state='timed_out_unknown';stopReason='uncertain_completion';}else{result.state='request_failed_unknown';stopReason='uncertain_transport';}}
   finally{clearTimeout(timer);}
   try{await saveJson(join(dir,'result.json'),result);}catch(error){result.state='result_evidence_write_failed_unknown';result.success=false;stopReason='result_evidence_write_failed';try{await saveJson(join(dir,'evidence-failure.json'),{state:'invalid_unknown',path:'result.json',message:error instanceof Error?error.message:'Result artifact write failed',request_sha256:requestHash});}catch(markerError){stderrFailure('result.json',markerError);result.state='evidence_sink_unavailable_unknown';stopReason='evidence_sink_unavailable';}}
   armResults[arm]=result;
   const bucket=usage[arm],reported=result.prompt_eval_count!==null&&result.eval_count!==null&&result.total_duration_ns!==null;
   if(!reported)bucket.all_reported=false;
   if(bucket.all_reported){bucket.prompt_tokens+=Number(result.prompt_eval_count);bucket.completion_tokens+=Number(result.eval_count);bucket.duration_ns+=Number(result.total_duration_ns);}
   else bucket.prompt_tokens=bucket.completion_tokens=bucket.duration_ns=null;
   options.onProgress?.({kind:'multifamily-arm',pair:index+1,family:task.family,arm,state:result.state,prompt_eval_count:result.prompt_eval_count,eval_count:result.eval_count});
   if(stopStates.has(String(result.state))){stopReason=stopReason??String(result.state);break;}
  }
  try{await saveJson(join(output,`pair-${String(index+1).padStart(2,'0')}.json`),pair);}catch(error){stopReason='pair_evidence_write_failed';await writeFailureMarker(output,writer,`pair-${String(index+1).padStart(2,'0')}.json`,error,pair);}
 }
 const after=await getTags().catch(()=>null);const byArm=Object.fromEntries(ARMS.map(arm=>{const assigned=pairs.map(p=>p.arms as Record<Arm,Record<string,unknown>>).map(arms=>arms[arm]);const successes=assigned.filter(r=>r?.success===true).length;return [arm,{intent_to_treat_denominator:tasks.length,successes,success_rate:successes/tasks.length,paired_complete_denominator:pairs.filter(p=>ARMS.every(a=>{const r=(p.arms as Record<Arm,Record<string,unknown>>)[a];return r&&r.identity_valid===true&&!stopStates.has(String(r.state));})).length}]}));
 const modelUnchanged=after?.digest===initial.digest;if(!modelUnchanged)stopReason=stopReason??'model_digest_changed_or_unavailable';
 const pairedCompleteCount=pairs.filter(p=>ARMS.every(a=>{const r=(p.arms as Record<Arm,Record<string,unknown>>)[a];return r&&r.identity_valid===true&&!stopStates.has(String(r.state));})).length;
 for(const summary of Object.values(byArm) as Array<Record<string,unknown>>){summary.paired_complete_denominator=tasks.length;summary.paired_complete_count=pairedCompleteCount;}
 let final:Record<string,unknown>={...report,status:stopReason?'incomplete':'completed',stop_reason:stopReason,model_digest_after:after?.digest??null,model_digest_unchanged:modelUnchanged,comparison_valid:stopReason===null&&modelUnchanged,pairs,by_arm:byArm,usage,cost:{monetary_inference_usd:0,energy_usd:null,hardware_opportunity_usd:null,procedure_authoring_cost_usd:null,retrieval_preparation_cost_usd:null,verification_cost_usd:null,storage_and_maintenance_cost_usd:null,cost_per_verified_success:null},limitations:['Synthetic deterministic fixtures; not real-world model generalization','Native family procedures are fixed supplied artifacts, not evidence about their original generation cost','Local Ollama usage metadata is not independent billing or hardware-cost evidence','No paid service is called']};
 try{await saveJson(join(output,'report.json'),final);}catch(error){final={...final,status:'incomplete',comparison_valid:false,stop_reason:'report_evidence_write_failed'};await writeFailureMarker(output,writer,'report.json',error,final);}
 const files:Array<{path:string;sha256:string}>=[];const visit=async(dir:string)=>{for(const entry of await readdir(dir,{withFileTypes:true})){const p=join(dir,entry.name);if(p===join(output,'sha256.json'))continue;if(entry.isDirectory())await visit(p);else files.push({path:p.slice(output.length+1),sha256:createHash('sha256').update(await readFile(p)).digest('hex')});}};await visit(output);files.sort((a,b)=>a.path.localeCompare(b.path));
 const hashManifest={algorithm:'sha256',files};try{await saveJson(join(output,'sha256.json'),hashManifest);}catch(error){final={...final,status:'incomplete',comparison_valid:false,stop_reason:'sha256_manifest_write_failed'};await writeFailureMarker(output,writer,'sha256.json',error,{intended_manifest:hashManifest,invalidated_report:final});}
 return final;
}
