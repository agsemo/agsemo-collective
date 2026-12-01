import {isRecord,type JsonFetch} from './wire.mts';
import {mkdir,readFile,rename,open,link,unlink,readdir} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash,randomUUID} from 'node:crypto';

const BASE='https://backend.telegraphprotocol.com';
const digest=(value:string)=>createHash('sha256').update(value).digest('hex');

export interface JobResponse {status:'running'|'complete'|'partial'|'failed'|'unsupported';jobId?:string;answer?:string;costUsd?:number|null;reason?:string|null}
export interface PurchaseOperation {id:string;requestHash:string;reserved:number;state:'unknown'|'running'|'delivered';created_at:string;http_status?:number;jobId?:string;response?:JobResponse}
export interface AccountingSupplement {
 schema_version:1;
 observation_id:string;
 observed_at:string;
 operation_id:string;
 request_hash:string;
 job_id:string;
 reserved_micro_usdc:number;
 job_status:JobResponse['status'];
 reported_cost_usd:number|null;
 cost_above_reserved_cap:boolean;
 incident:'reported_cost_exceeds_reserved_cap'|null;
 accounting_state:'provider_reported'|'unknown';
 settlement:'unverified';
 source:'authenticated_job_get';
}
type JournalState=Record<string,PurchaseOperation>;
function assertOperationId(id:string):void {if(['__proto__','constructor','prototype'].includes(id)||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw Error('Invalid operation id');}
function parseJob(value:unknown,expectedJobId?:string):JobResponse {
 if(!isRecord(value)||!['running','complete','completed','partial','failed','unsupported'].includes(String(value.status)))throw Error('Unrecognized job response');
 if(value.jobId!==undefined&&(typeof value.jobId!=='string'||!/^[a-zA-Z0-9-]+$/.test(value.jobId)))throw Error('Invalid job id');
 if(value.id!==undefined&&(typeof value.id!=='string'||!/^[a-zA-Z0-9-]+$/.test(value.id)))throw Error('Invalid job id');
 if(value.id!==undefined&&value.jobId!==undefined&&value.id!==value.jobId)throw Error('Mismatched job id');
 const jobId=typeof value.jobId==='string'?value.jobId:typeof value.id==='string'?value.id:undefined;
 if(expectedJobId!==undefined) {
  const returnedIds=[value.id,value.jobId].filter((candidate):candidate is string=>typeof candidate==='string');
  if(returnedIds.length===0||returnedIds.some(candidate=>candidate!==expectedJobId))throw Error('Mismatched job id');
 }
 if(value.status==='completed'&&value.outcome!=='complete')throw Error('Unrecognized completed job outcome');
 if(value.status==='failed'&&value.outcome!==undefined&&value.outcome!=='failed')throw Error('Inconsistent failed job outcome');
 if((value.status==='complete'||value.status==='completed')&&value.outcome!==undefined&&value.outcome!=='complete')throw Error('Inconsistent completed job outcome');
 if(value.answer!==undefined&&typeof value.answer!=='string')throw Error('Invalid answer');
 if(value.costUsd!==undefined&&value.costUsd!==null&&(typeof value.costUsd!=='number'||!Number.isFinite(value.costUsd)||value.costUsd<0))throw Error('Invalid reported cost');
 if(value.reason!==undefined&&value.reason!==null&&typeof value.reason!=='string')throw Error('Invalid job reason');
 const status=value.status==='completed'?'complete':value.status as JobResponse['status'];
 return {status,...(jobId===undefined?{}:{jobId}),...(value.answer===undefined?{}:{answer:value.answer as string}),...(value.costUsd===undefined?{}:{costUsd:value.costUsd as number|null}),...(value.reason===undefined?{}:{reason:value.reason as string|null})};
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
    const body=parseJob(await response.json());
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
   const body=parseJob(await response.json(),op.jobId);op.response=body;op.state=body.status==='running'?'running':'delivered';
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
  const job=parseJob(await response.json(),jobId);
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
