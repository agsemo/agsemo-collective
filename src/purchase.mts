import {isRecord,type JsonFetch} from './wire.mts';
import {mkdir,readFile,rename,open,link,unlink,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const BASE='https://backend.telegraphprotocol.com';
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');

export type JobResponseEndpoint='POST /agent/chat'|'GET /agent/jobs/{jobId}';
export interface JobAttribution {
 schema_version:1;
 endpoint:JobResponseEndpoint;
 observed_at:string;
 // Hash of exact response text only; null when the fetch adapter exposes parsed JSON alone.
 raw_response_sha256:string|null;
 // Hash of JSON.stringify(parsedResponse), set only when exact raw text is unavailable.
 serialization_sha256:string|null;
 conversation_id:string|null;
 message_id:string|null;
 source_ids:string[]|null;
 reported_provider_ids:string[]|null;
 reported_receipt_ids:string[]|null;
}
export interface JobResponse {status:'running'|'complete'|'partial'|'failed'|'unsupported';jobId?:string;answer?:string;costUsd?:number|null;reason?:string|null;attribution?:JobAttribution}
export interface PurchaseOperation {id:string;requestHash:string;reserved:number;state:'unknown'|'running'|'delivered';created_at:string;http_status?:number;jobId?:string;response?:JobResponse}
export interface AccountingSupplement {
 schema_version:1;
 observation_id:string;
 observed_at:string;
 operation_id:string;
 request_hash:string;
 job_id:string|null;
 reserved_micro_usdc:number;
 job_status:JobResponse['status'];
 reported_cost_usd:number|null;
 cost_above_reserved_cap:boolean;
 cost_disagreement?:boolean;
 incident:'reported_cost_exceeds_reserved_cap'|'reported_cost_disagrees_with_prior_observation'|null;
 accounting_state:'provider_reported'|'unknown';
 settlement:'unverified';
 source:'authenticated_job_get'|'provider_post_response';
}
type JournalState=Record<string,PurchaseOperation>;
function assertOperationId(id:string):void {if(['__proto__','constructor','prototype'].includes(id)||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw Error('Invalid operation id');}
export interface JobResponseNormalizationContext {
 endpoint:JobResponseEndpoint;
 expectedJobId?:string;
 observedAt?:string;
 rawResponse?:string;
}
const IDENTIFIER=/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/;
const MAX_ATTRIBUTION_ITEMS=16;
const CREDENTIAL_LIKE_PREFIX=/^(?:anjoman|tgk|bearer|token|secret|api[_-]?key|authorization|auth|access[_-]?token)/i;
function safeIdentifier(value:unknown,allowReceiptHash=false):string|null {
 if(typeof value==='number'&&Number.isSafeInteger(value)&&value>=0)value=String(value);
 if(typeof value==='string'&&allowReceiptHash&&/^0x[0-9a-f]{64}$/i.test(value))return value;
 if(typeof value!=='string'||!IDENTIFIER.test(value)||CREDENTIAL_LIKE_PREFIX.test(value)||/^0x(?:[0-9a-f]{40}|[0-9a-f]{64})$/i.test(value)||/^[^@\s]+@[^@\s]+$/.test(value))return null;
 return value;
}
function collectIds(items:unknown,keys:readonly string[],allowString=false,allowReceiptHashStrings=false):string[]|null {
 if(items===undefined||items===null)return null;
 if(!Array.isArray(items)||items.length>MAX_ATTRIBUTION_ITEMS)return null;
 const ids:string[]=[];
 for(const item of items){
  let raw:unknown,field:string|undefined;
  if(allowString&&typeof item==='string')raw=item;
  else if(isRecord(item))for(const key of keys)if(item[key]!==undefined){raw=item[key];field=key;break;}
  const isReceiptHash=allowReceiptHashStrings||field==='receiptHash'||field==='receipt_hash';
  const id=safeIdentifier(raw,isReceiptHash);if(id!==null&&!ids.includes(id))ids.push(id);
 }
 return ids.length?ids:null;
}
function collectReceiptHashes(items:unknown):string[]|null {
 if(items===undefined||items===null)return null;
 if(!Array.isArray(items)||items.length>MAX_ATTRIBUTION_ITEMS)return null;
 const hashes:string[]=[];
 for(const item of items)if(isRecord(item))for(const key of ['receiptHash','receipt_hash']){
  const hash=safeIdentifier(item[key],true);
  if(hash!==null&&/^0x[0-9a-f]{64}$/i.test(hash)&&!hashes.includes(hash))hashes.push(hash);
 }
 return hashes.length?hashes:null;
}
function mergeIds(...lists:Array<string[]|null>):string[]|null {
 const merged:string[]=[];
 for(const list of lists)for(const id of list??[])if(!merged.includes(id))merged.push(id);
 return merged.length&&merged.length<=MAX_ATTRIBUTION_ITEMS?merged:null;
}
export function normalizeJobAttribution(value:unknown):JobAttribution|undefined {
 if(!isRecord(value)||value.schema_version!==1||
   (value.endpoint!=='POST /agent/chat'&&value.endpoint!=='GET /agent/jobs/{jobId}')||
   typeof value.observed_at!=='string'||!Number.isFinite(Date.parse(value.observed_at)))return undefined;
 const rawHash=value.raw_response_sha256,serializedHash=value.serialization_sha256;
 const validHash=(hash:unknown):hash is string=>typeof hash==='string'&&/^[a-f0-9]{64}$/.test(hash);
 if(!((rawHash===null||validHash(rawHash))&&(serializedHash===null||validHash(serializedHash)))||
   (rawHash===null)===(serializedHash===null))return undefined;
 const idList=(field:unknown,receiptHashes=false):string[]|null|undefined=>field===null?null:
  Array.isArray(field)&&field.length<=MAX_ATTRIBUTION_ITEMS?collectIds(field,[],true,receiptHashes):undefined;
 const sourceIds=idList(value.source_ids),providerIds=idList(value.reported_provider_ids),receiptIds=idList(value.reported_receipt_ids,true);
 if(sourceIds===undefined||providerIds===undefined||receiptIds===undefined)return undefined;
 return {schema_version:1,endpoint:value.endpoint,observed_at:value.observed_at,raw_response_sha256:rawHash as string|null,serialization_sha256:serializedHash as string|null,
  conversation_id:safeIdentifier(value.conversation_id),message_id:safeIdentifier(value.message_id),source_ids:sourceIds,
  reported_provider_ids:providerIds,reported_receipt_ids:receiptIds};
}
export function normalizeJobResponse(value:unknown,context?:JobResponseNormalizationContext):JobResponse {
 if(!isRecord(value)||!['running','complete','completed','partial','failed','unsupported'].includes(String(value.status)))throw Error('Unrecognized job response');
 if(value.jobId!==undefined&&(typeof value.jobId!=='string'||!/^[a-zA-Z0-9-]+$/.test(value.jobId)))throw Error('Invalid job id');
 if(value.id!==undefined&&(typeof value.id!=='string'||!/^[a-zA-Z0-9-]+$/.test(value.id)))throw Error('Invalid job id');
 if(value.id!==undefined&&value.jobId!==undefined&&value.id!==value.jobId)throw Error('Mismatched job id');
 const jobId=typeof value.jobId==='string'?value.jobId:typeof value.id==='string'?value.id:undefined;
 if(context?.expectedJobId!==undefined) {
  const returnedIds=[value.id,value.jobId].filter((candidate):candidate is string=>typeof candidate==='string');
  if(returnedIds.length===0||returnedIds.some(candidate=>candidate!==context.expectedJobId))throw Error('Mismatched job id');
 }
 if(value.status==='completed'&&value.outcome!=='complete')throw Error('Unrecognized completed job outcome');
 if(value.status==='failed'&&value.outcome!==undefined&&value.outcome!=='failed')throw Error('Inconsistent failed job outcome');
 if((value.status==='complete'||value.status==='completed')&&value.outcome!==undefined&&value.outcome!=='complete')throw Error('Inconsistent completed job outcome');
 if(value.answer!==undefined&&typeof value.answer!=='string')throw Error('Invalid answer');
 if(value.costUsd!==undefined&&value.costUsd!==null&&(typeof value.costUsd!=='number'||!Number.isFinite(value.costUsd)||value.costUsd<0))throw Error('Invalid reported cost');
 if(value.reason!==undefined&&value.reason!==null&&typeof value.reason!=='string')throw Error('Invalid job reason');
 const status=value.status==='completed'?'complete':value.status as JobResponse['status'];
 let attribution=context?makeAttribution(value,context):normalizeJobAttribution(value.attribution);
 return {status,...(jobId===undefined?{}:{jobId}),...(value.answer===undefined?{}:{answer:value.answer as string}),...(value.costUsd===undefined?{}:{costUsd:value.costUsd as number|null}),...(value.reason===undefined?{}:{reason:value.reason as string|null}),...(attribution?{attribution}:{})};
}
function makeAttribution(value:Record<string,unknown>,context:JobResponseNormalizationContext):JobAttribution {
 const rawResponseSha256=context.rawResponse===undefined?null:digest(context.rawResponse);
 const serializationSha256=context.rawResponse===undefined?digest(JSON.stringify(value)):null;
 const sources=Array.isArray(value.sources)?value.sources:undefined;
 const steps=Array.isArray(value.steps)?value.steps:undefined;
 const receipts=Array.isArray(value.receipts)?value.receipts:undefined;
 const providers=Array.isArray(value.providers)?value.providers:undefined;
 return {schema_version:1,endpoint:context.endpoint,observed_at:context.observedAt??new Date().toISOString(),raw_response_sha256:rawResponseSha256,serialization_sha256:serializationSha256,
  conversation_id:safeIdentifier(value.conversationId),message_id:safeIdentifier(value.messageId),
  source_ids:collectIds(sources,['sourceId','source_id','id']),
  reported_provider_ids:mergeIds(collectIds([...(sources??[]),...(steps??[])],['providerId','provider_id','minerId','miner_id']),collectIds(providers,['providerId','provider_id','minerId','miner_id','id'])),
  reported_receipt_ids:mergeIds(
   collectIds(receipts,['receiptId','receipt_id','receiptHash','receipt_hash','id'],true),
   collectIds([value,...(steps??[]),...(sources??[])],['receiptId','receipt_id','receiptHash','receipt_hash']),
   collectReceiptHashes([value,...(receipts??[]),...(steps??[]),...(sources??[])])
  )};
}
function parseJob(value:unknown,expectedJobId?:string):JobResponse {
 return normalizeJobResponse(value,expectedJobId===undefined?undefined:{endpoint:'GET /agent/jobs/{jobId}',expectedJobId});
}
async function parseObservedJob(response:Awaited<ReturnType<JsonFetch>>,context:JobResponseNormalizationContext):Promise<JobResponse> {
 if(response.text){
  const raw=await response.text();
  return normalizeJobResponse(JSON.parse(raw),{...context,rawResponse:raw});
 }
 const value=await response.json();
 return normalizeJobResponse(value,context);
}
function parseState(value:unknown):JournalState {
 if(!isRecord(value))throw Error('Invalid journal');
 for(const [id,op] of Object.entries(value)) {
  if(!isRecord(op)||op.id!==id||typeof op.requestHash!=='string'||!Number.isSafeInteger(op.reserved)||Number(op.reserved)<1||typeof op.created_at!=='string'||!['unknown','running','delivered'].includes(String(op.state)))throw Error('Invalid journal operation');
  if(op.response!==undefined)parseJob(op.response);
 }
 return value as JournalState;
}
// One local journal owns the total budget and serializes payment attempts
export class PurchaseJournal {
 private directory:string;private cap:number|undefined;private key:string|undefined;private fetch:JsonFetch;
 constructor({directory,totalMicroUsdc,apiKey,fetchImpl=fetch}:{directory:string;totalMicroUsdc?:number;apiKey?:string;fetchImpl?:JsonFetch}) {
  if(totalMicroUsdc!==undefined&&(!Number.isSafeInteger(totalMicroUsdc)||totalMicroUsdc<1))throw Error('Explicit positive budget required');
  this.directory=directory;this.cap=totalMicroUsdc;this.key=apiKey;this.fetch=fetchImpl;
 }
 private async locked<T>(fn:()=>Promise<T>):Promise<T> {
  await mkdir(this.directory,{recursive:true,mode:0o700});
  const lock=await open(join(this.directory,'lock'),'wx',0o600);
  try {return await fn();}finally{await lock.close();const {unlink}=await import('node:fs/promises');await unlink(join(this.directory,'lock'));}
 }
 private async read():Promise<JournalState>{try{return parseState(JSON.parse(await readFile(join(this.directory,'operations.json'),'utf8')));}catch(e){if(isRecord(e)&&e.code==='ENOENT')return {};throw e;}}
 private async save(state:JournalState):Promise<void>{const file=join(this.directory,'operations.json');const handle=await open(file+'.tmp','w',0o600);try{await handle.writeFile(JSON.stringify(state,null,2));await handle.sync();}finally{await handle.close();}await rename(file+'.tmp',file);if(process.platform==='win32')return; // Windows cannot fsync a directory handle
  const dir=await open(this.directory,'r');try{await dir.sync();}finally{await dir.close();}}
 async perform({id,message,maxMicroUsdc}:{id:string;message:string;maxMicroUsdc:number}):Promise<PurchaseOperation> {
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  const cap=this.cap;
  if(cap===undefined)throw Error('Explicit positive budget required');
  if(['__proto__','constructor','prototype'].includes(id)||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw Error('Invalid operation id');
  if(typeof message!=='string'||message.length<1||message.length>2000)throw Error('Public message must contain 1 to 2000 characters');
  if(!Number.isSafeInteger(maxMicroUsdc)||maxMicroUsdc<1)throw Error('Explicit request budget required');
  return this.locked(async()=>{
   const state=await this.read(),requestHash=digest(message);
   if(Object.hasOwn(state,id)) {
    if(state[id].requestHash!==requestHash||state[id].reserved!==maxMicroUsdc)throw Error('Idempotency conflict');
    return state[id];
   }
   const held=Object.values(state).reduce((sum,op)=>sum+op.reserved,0);
   if(held+maxMicroUsdc>cap)throw Error('Total budget exceeded');
   const op:PurchaseOperation={id,requestHash,reserved:maxMicroUsdc,state:'unknown',created_at:new Date().toISOString()};
   state[id]=op;await this.save(state);
   try {
    const response=await this.fetch(BASE+'/agent/chat',{method:'POST',redirect:'error',headers:{authorization:`Bearer ${this.key}`,'content-type':'application/json'},body:JSON.stringify({message,stream:false,maxSpendUsd:maxMicroUsdc/1e6}),signal:AbortSignal.timeout(100000)});
    op.http_status=response.status;
    const body=await parseObservedJob(response,{endpoint:'POST /agent/chat'});
    if(typeof body.jobId==='string'&&/^[a-zA-Z0-9-]+$/.test(body.jobId))op.jobId=body.jobId;
    if(response.ok){op.state=body.status==='running'?'running':'delivered';op.response=body;}
    else op.state='unknown';
   }catch {op.state='unknown';}
   await this.save(state);return structuredClone(op);
  });
 }
 async reconcile(id:string):Promise<PurchaseOperation> {
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  return this.locked(async()=>{
   const state=await this.read(),op=state[id];
   if(!op)throw Error('Unknown operation');
   if(!op.jobId||op.state==='delivered')return op;
   const response=await this.fetch(BASE+'/agent/jobs/'+encodeURIComponent(op.jobId),{redirect:'error',headers:{authorization:`Bearer ${this.key}`},signal:AbortSignal.timeout(20000)});
   if(!response.ok)throw Error('Job reconciliation failed');
   const body=await parseObservedJob(response,{endpoint:'GET /agent/jobs/{jobId}',expectedJobId:op.jobId});op.response=body;op.state=body.status==='running'?'running':'delivered';
   await this.save(state);return structuredClone(op);
  });
 }
 async inspect(id:string):Promise<PurchaseOperation>{
  assertOperationId(id);
  const state=await this.read();
  if(!Object.hasOwn(state,id))throw Error('Unknown operation');
  return structuredClone(state[id]);
 }
 async refreshAccounting(id:string):Promise<AccountingSupplement>{
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  assertOperationId(id);
  const state=await this.read(),operation=state[id];
  if(!operation)throw Error('Unknown operation');
  if(operation.state!=='delivered')throw Error('Only a delivered operation can refresh accounting');
  if(!operation.jobId)throw Error('Delivered operation has no job id');
  if(!/^[a-f0-9]{64}$/.test(operation.requestHash)||operation.response?.jobId!==undefined&&operation.response.jobId!==operation.jobId)throw Error('Delivered operation binding is invalid');
  const jobId=operation.jobId;
  const response=await this.fetch(BASE+'/agent/jobs/'+encodeURIComponent(jobId),{
   method:'GET',redirect:'error',cache:'no-store',headers:{authorization:`Bearer ${this.key}`,accept:'application/json'},signal:AbortSignal.timeout(20000),
  });
  if(!response.ok)throw Error('Accounting refresh failed');
  const job=await parseObservedJob(response,{endpoint:'GET /agent/jobs/{jobId}',expectedJobId:jobId});
  const reportedCost=job.costUsd??null;
  const aboveCap=reportedCost!==null&&reportedCost*1_000_000>operation.reserved;
  const supplement:AccountingSupplement={
   schema_version:1,observation_id:randomUUID(),observed_at:new Date().toISOString(),operation_id:operation.id,
   request_hash:operation.requestHash,job_id:jobId,reserved_micro_usdc:operation.reserved,job_status:job.status,
   reported_cost_usd:reportedCost,cost_above_reserved_cap:aboveCap,
   incident:aboveCap?'reported_cost_exceeds_reserved_cap':null,
   accounting_state:reportedCost===null?'unknown':'provider_reported',settlement:'unverified',source:'authenticated_job_get',
  };
  await this.#saveAccountingSupplement(supplement);
  return structuredClone(supplement);
 }
 async getAccountingSupplements(id:string):Promise<AccountingSupplement[]>{
  assertOperationId(id);
  const state=await this.read(),operation=state[id];
  if(!operation)throw Error('Unknown operation');
  const directory=join(this.directory,'accounting',id);
  let names:string[];
  try{names=await readdir(directory);}catch(error){if(isRecord(error)&&error.code==='ENOENT')return [];throw error;}
  const supplements:AccountingSupplement[]=[];
  for(const name of names){
   if(!/^[a-zA-Z0-9T_-]+-[0-9a-f-]{36}\.json$/.test(name))continue;
   const value=JSON.parse(await readFile(join(directory,name),'utf8')) as unknown;
   if(!isRecord(value)||value.schema_version!==1||value.operation_id!==id||typeof value.observed_at!=='string'||!Number.isFinite(Date.parse(value.observed_at))||typeof value.observation_id!=='string'||typeof value.request_hash!=='string'||value.request_hash!==operation.requestHash||typeof value.job_id!=='string'||value.job_id!==operation.jobId||typeof value.reserved_micro_usdc!=='number'||value.reserved_micro_usdc!==operation.reserved||!(value.reported_cost_usd===null||typeof value.reported_cost_usd==='number'&&Number.isFinite(value.reported_cost_usd)&&value.reported_cost_usd>=0)||typeof value.cost_above_reserved_cap!=='boolean'||!['running','complete','partial','failed','unsupported'].includes(String(value.job_status))||(value.incident!==null&&value.incident!=='reported_cost_exceeds_reserved_cap')||(value.accounting_state!=='provider_reported'&&value.accounting_state!=='unknown')||value.settlement!=='unverified'||value.source!=='authenticated_job_get')throw Error('Invalid accounting supplement');
   const aboveCap=value.reported_cost_usd!==null&&Number(value.reported_cost_usd)*1_000_000>operation.reserved;
   if(value.cost_above_reserved_cap!==aboveCap||value.incident!==(aboveCap?'reported_cost_exceeds_reserved_cap':null)||value.accounting_state!==(value.reported_cost_usd===null?'unknown':'provider_reported'))throw Error('Inconsistent accounting supplement');
   supplements.push(value as unknown as AccountingSupplement);
  }
  return supplements.sort((a,b)=>a.observed_at.localeCompare(b.observed_at)||a.observation_id.localeCompare(b.observation_id));
 }
 async #saveAccountingSupplement(supplement:AccountingSupplement):Promise<void>{
  const directory=join(this.directory,'accounting',supplement.operation_id);
  await mkdir(directory,{recursive:true,mode:0o700});
  const timestamp=supplement.observed_at.replace(/[:.]/g,'-');
  const file=join(directory,`${timestamp}-${supplement.observation_id}.json`),temporary=join(directory,`.${supplement.observation_id}.tmp`);
  const handle=await open(temporary,'wx',0o600);
  try{await handle.writeFile(JSON.stringify(supplement,null,2));await handle.sync();}catch(error){await handle.close();await unlink(temporary).catch(()=>{});throw error;}
  await handle.close();
  try{await link(temporary,file);}catch(error){await unlink(temporary).catch(()=>{});throw error;}
  await unlink(temporary);
  if(process.platform!=='win32'){const dir=await open(directory,'r');try{await dir.sync();}finally{await dir.close();}}
 }
}
