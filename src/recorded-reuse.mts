import {createHash} from 'node:crypto';
import {SyntheticInventoryCoordinator,AtomicFileCoordinatorStore,type CoordinatorSnapshot,type CoordinatorTask,type CoordinatorTaskResult,type PurchaseProvenanceReference} from './coordinator.mts';
import {environmentFor} from './inventory-api.mts';
import {parseProposal} from './proposal.mts';
import {parseFlatProcedure} from './flat-procedure.mts';
import {canonicalJson,type Json,type Procedure} from './runtime.mts';
import {verifyEvidenceDocument} from './evidence-dispatch.mts';
import {CoordinatorDiagnosticError,newTaskId,type DiagnosticStage} from './coordinator-diagnostics.mts';

const MAX_SOURCE_BYTES=2*1024*1024;
const SHA256=/^[a-f0-9]{64}$/;
const ACCESS={tenant:'recorded-reuse-operator',collective:'telegraph-procedure-reuse'} as const;
export interface RecordedReuseOptions {statePath:string;task:CoordinatorTask;purchaseBytes?:Uint8Array;autonomousBytes?:Uint8Array;diagnosticTaskId?:string;taskInputSha256?:string}
export interface RecordedReuseResult {task:CoordinatorTaskResult;snapshot:CoordinatorSnapshot;verification:unknown|null}

function object(value:unknown):value is Record<string,unknown>{return value!==null&&typeof value==='object'&&!Array.isArray(value);}
function digest(bytes:Uint8Array):string{return createHash('sha256').update(bytes).digest('hex');}
export function parseRecordedJson(bytes:Uint8Array,label='Input JSON'):unknown {
 if(!(bytes instanceof Uint8Array)||bytes.byteLength<1||bytes.byteLength>MAX_SOURCE_BYTES)throw Error(`${label} must be 1 byte to 2 MiB`);
 let text:string;try{text=new TextDecoder('utf-8',{fatal:true}).decode(bytes);}catch{throw Error(`${label} is not valid UTF-8`);}
 let offset=0,nodes=0;
 const token=/(?:true|false|null|-?(?:0|[1-9][0-9]*)(?:\.[0-9]+)?(?:[eE][+-]?[0-9]+)?)/y;
 const whitespace=()=>{while(/[\t\n\r ]/.test(text[offset]??''))offset++;};
 const string=():string=>{
  const start=offset;if(text[offset]!=='"')throw Error('Invalid JSON string');offset++;
  while(offset<text.length){const char=text[offset]!;if(char==='"'){offset++;return JSON.parse(text.slice(start,offset)) as string;}if(char==='\\'){offset+=2;continue;}if(char.charCodeAt(0)<0x20)throw Error('Invalid JSON string');offset++;}
  throw Error('Unterminated JSON string');
 };
 const value=(depth:number):unknown=>{
  if(depth>64)throw Error('JSON nesting exceeds 64 levels');if(++nodes>100_000)throw Error('JSON node count exceeds 100000');whitespace();const char=text[offset];
  if(char==='"')return string();
  if(char==='{'){
   offset++;whitespace();const record:Record<string,unknown>={};const seen=new Set<string>();if(text[offset]==='}'){offset++;return record;}
   while(true){whitespace();const key=string();if(seen.has(key))throw Error('Duplicate JSON object key');seen.add(key);whitespace();if(text[offset++]!==':')throw Error('Invalid JSON object');const child=value(depth+1);Object.defineProperty(record,key,{value:child,enumerable:true,writable:true,configurable:true});whitespace();const next=text[offset++];if(next==='}')return record;if(next!==',')throw Error('Invalid JSON object');}
  }
  if(char==='['){offset++;whitespace();const list:unknown[]=[];if(text[offset]===']'){offset++;return list;}while(true){list.push(value(depth+1));whitespace();const next=text[offset++];if(next===']')return list;if(next!==',')throw Error('Invalid JSON array');}}
  token.lastIndex=offset;const match=token.exec(text);
  if(!match)throw Error('Invalid JSON value');offset=token.lastIndex;return JSON.parse(match[0]) as unknown;
 };
 try{const parsed=value(0);whitespace();if(offset!==text.length)throw Error('Trailing JSON content');return parsed;}catch(error){throw Error(`${label} is not strict JSON: ${error instanceof Error?error.message:'invalid input'}`);}
}
function requireSha(value:unknown,label:string):asserts value is string {if(typeof value!=='string'||!SHA256.test(value))throw Error(`Invalid ${label} SHA-256`);}
function assertBindings(value:unknown):void {
 if(!object(value)||value.status!=='verified'||!object(value.checks)||value.checks.operation!==true||value.checks.job!==true||value.checks.request!==true||value.checks.answer!==true||value.checks.procedure!==true)throw Error('Purchase evidence bindings are not verified');
}
function validateSources(purchase:unknown,autonomous:unknown,purchaseBytes:Uint8Array,autonomousBytes:Uint8Array):{procedure:Procedure;provenance:PurchaseProvenanceReference;verification:unknown} {
 if(!object(purchase)||purchase.schema_version!==1||typeof purchase.operation_id!=='string'||!purchase.operation_id.trim()||purchase.operation_id.length>128||typeof purchase.job_id!=='string'||!purchase.job_id.trim()||purchase.job_id.length>128||purchase.state!=='delivered'||purchase.response_status!=='complete'||typeof purchase.answer!=='string')throw Error('Purchase evidence is not a complete delivered procedure');
 requireSha(purchase.request_hash,'purchase request');requireSha(purchase.answer_sha256,'purchase answer');
 if(digest(Buffer.from(purchase.answer,'utf8'))!==purchase.answer_sha256)throw Error('Purchase answer hash mismatch');
 if(!Number.isSafeInteger(purchase.cap_micro_usdc)||Number(purchase.cap_micro_usdc)<1||Number(purchase.cap_micro_usdc)>100_000_000)throw Error('Invalid purchase request cap');
 const cost=purchase.reported_cost_usd;if(cost!==null&&(typeof cost!=='number'||!Number.isFinite(cost)||cost<0||cost>100))throw Error('Invalid provider-reported cost');
 if(!object(autonomous)||autonomous.schema_version!==1||autonomous.outcome!=='purchased_procedure_used'||autonomous.used_purchased_content!==true||autonomous.purchase_attempts!==1||autonomous.purchase_state!=='delivered'||autonomous.job_id!==purchase.job_id||autonomous.operation_id!==purchase.operation_id||autonomous.request_sha256!==purchase.request_hash||autonomous.answer_sha256!==purchase.answer_sha256||autonomous.http_status!==purchase.http_status||autonomous.settlement!=='unverified'||!object(autonomous.decision)||autonomous.decision.action!=='buy'||!object(autonomous.decision.inputs)||autonomous.decision.inputs.max_micro_usdc!==purchase.cap_micro_usdc||!object(autonomous.transfer))throw Error('Autonomous report is not bound to the delivered purchase');
 const transfer=autonomous.transfer;
 if(!object(transfer.provider_evidence)||transfer.provider_evidence.operation_id!==purchase.operation_id||transfer.provider_evidence.job_id!==purchase.job_id||transfer.provider_evidence.request_hash!==purchase.request_hash||transfer.provider_evidence.settlement!=='unverified'||transfer.provider_evidence.source!=='Telegraph API'||transfer.provider_evidence.reported_cost_usd!==purchase.reported_cost_usd||autonomous.reported_cost_usd!==purchase.reported_cost_usd||!object(transfer.capsule)||!object(transfer.capsule.procedure)||!object(transfer.checks)||Object.values(transfer.checks).length===0||!Object.values(transfer.checks).every(check=>check===true))throw Error('Autonomous transfer does not verify the purchase provenance');
 let procedure:Procedure;try{procedure=/^\s*(?:\{|```(?:json)?\s*\n)/i.test(purchase.answer)?parseProposal(purchase.answer):parseFlatProcedure(purchase.answer);}catch{throw Error('Paid procedure could not be parsed unchanged');}
 if(canonicalJson(procedure as unknown as Json)!==canonicalJson(transfer.capsule.procedure as unknown as Json))throw Error('Parsed purchase answer differs from the signed historical capsule procedure');
 const evidenceDocument={bundle_format:'agsemo-autonomous-evidence/1',source_report:autonomous,purchase_evidence:purchase};
 const verification=verifyEvidenceDocument(evidenceDocument);
 if(!object(verification)||verification.status!=='verified')throw Error('Autonomous evidence document failed strict verification');
 assertBindings(verification.purchaseBindings);
 const provenance:PurchaseProvenanceReference=Object.freeze({purchaseEvidenceSha256:digest(purchaseBytes),autonomousReportSha256:digest(autonomousBytes),operationId:purchase.operation_id,jobId:purchase.job_id,requestSha256:purchase.request_hash,answerSha256:purchase.answer_sha256,reportedCostUsd:cost as number|null,settlement:'unverified'});
 return {procedure,provenance,verification};
}

/**
 * Replays verified purchase evidence through a fresh local coordinator capsule.
 * The original purchase and autonomous report are read-only source bytes; only their hashes and bound identifiers enter local state.
 */
export async function runRecordedReuse(options:RecordedReuseOptions):Promise<RecordedReuseResult> {
 const taskId=options?.diagnosticTaskId??newTaskId();let stage:DiagnosticStage='task_validation';
 const taskInputSha256=options?.taskInputSha256??null;
 try{
 if(!options||typeof options.statePath!=='string'||!options.statePath.trim())throw Error('Coordinator state path required');
 if(!options.task||typeof options.task!=='object'||(options.task.version!=='v1'&&options.task.version!=='v2'))throw Error('Invalid coordinator task contract version');
 const hasPurchase=options.purchaseBytes!==undefined,hasAutonomous=options.autonomousBytes!==undefined;
 if(hasPurchase!==hasAutonomous)throw Error('Provide both purchase and autonomous report bytes');
 stage='state_load';const store=new AtomicFileCoordinatorStore(options.statePath),snapshot=await store.load(ACCESS),contract=environmentFor(options.task.version);
 let acquisition:{procedure:Procedure;provenance:PurchaseProvenanceReference}|undefined,verification:unknown|null=null;
 stage='evidence_validation';
 if(hasPurchase&&hasAutonomous){
  stage='coordinator';if(snapshot.artifacts.some(item=>item.contractDigest===contract.contract_digest))throw Error('Coordinator already has an artifact for this contract; omit source evidence to reuse it');
  const purchaseBytes=options.purchaseBytes!,autonomousBytes=options.autonomousBytes!;
  stage='evidence_parse';const purchase=parseRecordedJson(purchaseBytes,'Purchase evidence'),autonomous=parseRecordedJson(autonomousBytes,'Autonomous report');
  stage='evidence_validation';const checked=validateSources(purchase,autonomous,purchaseBytes,autonomousBytes);acquisition={procedure:checked.procedure,provenance:checked.provenance};verification=checked.verification;
 }else{
  if(options.task.reuseCapsuleDigest){
   const pinned=snapshot.artifacts.find(item=>item.capsuleDigest===options.task.reuseCapsuleDigest);
   if(pinned&&!pinned.purchaseProvenance)throw Error('Pinned artifact has no recorded purchase provenance');
   if(!pinned&&!snapshot.artifacts.some(item=>item.purchaseProvenance))throw Error('Verified recorded purchase provenance is required for reuse');
  }else{
   const artifact=snapshot.artifacts.find(item=>item.contractDigest===contract.contract_digest);
   if(!artifact||!artifact.purchaseProvenance)throw Error('Verified recorded purchase provenance is required for reuse');
  }
 }
 const coordinator=new SyntheticInventoryCoordinator({access:ACCESS,store,acquireProcedure:async()=>{
  if(!acquisition)throw Error('Recorded reuse mode cannot acquire or invent a new procedure');
  return {procedure:acquisition.procedure,origin:'operator-supplied',purchaseCalls:0,purchaseProvenance:acquisition.provenance};
 }});
 stage='coordinator';const task=await coordinator.run(options.task,taskId,taskInputSha256??undefined);stage='state_reload';const next=await store.load(ACCESS);
 return {task,snapshot:next,verification};
 }catch(error){
  if(error instanceof CoordinatorDiagnosticError){const d=error.diagnostic;throw new CoordinatorDiagnosticError({taskId,taskInputSha256,stage:d.stage,failureStage:d.failure_stage,diagnosticPersistenceStage:d.diagnostic_persistence_stage,commitState:d.commit_state,errorCode:d.error_code},{cause:error},error.message);}
  throw new CoordinatorDiagnosticError({taskId,taskInputSha256,stage,errorCode:stage==='state_load'||stage==='state_reload'?'state_unavailable':stage==='evidence_parse'||stage==='evidence_validation'?'evidence_invalid':'execution_failed'},{cause:error},error instanceof Error?error.message:'Coordinator operation failed');
 }
}
