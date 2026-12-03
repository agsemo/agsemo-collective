import {createHash,randomUUID} from 'node:crypto';
import type {Principal} from './identity.mts';
import {MemoryStorage} from './storage.mts';
import {TaskError} from './tasks.mts';
import {resolveExecutionContract,requireSupportedExecutionContract,type ExecutionContract} from './task-contract.mts';
interface Operation {operation_id:string;task_id:string;tenant:string;collective:string;state:'queued'|'running'|'succeeded'|'failed';execution_contract:ExecutionContract;result?:unknown;error?:string;request_hash:string;attempts:number;lease_token?:string;lease_until?:Date}
const columns='operation_id,task_id,tenant_id AS tenant,collective_id AS collective,state,execution_contract,result,error,request_hash,attempts,lease_token,lease_until';
export interface WorkOptions {leaseSeconds?:number;maxAttempts?:number}
export class DurableTaskService {
 private storage:MemoryStorage;
 private run:(principal:Principal,contract?:ExecutionContract)=>Promise<unknown>;
 constructor(storage:MemoryStorage,run:(principal:Principal,contract?:ExecutionContract)=>Promise<unknown>){this.storage=storage;this.run=run;}
 async submit(principal:Principal,key:string|undefined,payload:unknown):Promise<Operation>{
  if(!principal.scopes.includes('tasks:write'))throw new TaskError(403,'Insufficient scope');
  if(!key||key.length>200)throw new TaskError(400,'Idempotency-Key required');
  const encoded=JSON.stringify(payload);if(encoded===undefined)throw new TaskError(400,'Invalid JSON');
  // Preserve the established wire-JSON hash: key order and legacy payload bytes remain identity-significant.
  const hash=createHash('sha256').update(encoded).digest('hex');
  return this.storage.transaction(principal.tenant,async client=>{
   const prior=await client.query<Operation>(`SELECT ${columns} FROM task_operations WHERE collective_id=$1 AND idempotency_key=$2`,[principal.collective,key]);
   if(prior.rows[0]){if(prior.rows[0].request_hash!==hash)throw new TaskError(409,'IDEMPOTENCY_CONFLICT');return prior.rows[0];}
   const contract=resolveExecutionContract(payload);
   await client.query(`INSERT INTO task_operations(tenant_id,collective_id,operation_id,task_id,idempotency_key,request_hash,execution_contract,state) VALUES($1,$2,$3,$4,$5,$6,$7,'queued') ON CONFLICT(tenant_id,collective_id,idempotency_key) DO NOTHING`,[principal.tenant,principal.collective,randomUUID(),randomUUID(),key,hash,contract]);
   const result=await client.query<Operation>(`SELECT ${columns} FROM task_operations WHERE collective_id=$1 AND idempotency_key=$2`,[principal.collective,key]);
   if(result.rows[0].request_hash!==hash)throw new TaskError(409,'IDEMPOTENCY_CONFLICT');return result.rows[0];
  });
 }
 async workOne(principal:Principal,{leaseSeconds=30,maxAttempts=3}:WorkOptions={}):Promise<boolean>{
  if(!principal.scopes.includes('tasks:write'))throw new TaskError(403,'Insufficient scope');
  if(!Number.isSafeInteger(leaseSeconds)||leaseSeconds<1||leaseSeconds>300||!Number.isSafeInteger(maxAttempts)||maxAttempts<1||maxAttempts>10)throw new TaskError(400,'Invalid worker limits');
  // Payloads accepted by submit are synthetic inventory transfers only; retries
  // therefore cannot repeat a payment or another externally settled side effect.
  const claimed=await this.storage.transaction(principal.tenant,async client=>{
   await client.query("UPDATE task_operations SET state='failed',error='Task failed after retry limit',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND collective_id=$2 AND state IN ('queued','running') AND attempts >= $3 AND (lease_until IS NULL OR lease_until<=clock_timestamp())",[principal.tenant,principal.collective,maxAttempts]);
   return (await client.query<Operation>(`WITH ready AS (
    SELECT tenant_id,operation_id FROM task_operations WHERE tenant_id=$1 AND collective_id=$2 AND state IN ('queued','running') AND attempts<$3 AND (lease_until IS NULL OR lease_until<=clock_timestamp()) ORDER BY created_at,operation_id FOR UPDATE SKIP LOCKED LIMIT 1
   ) UPDATE task_operations o SET state='running',started_at=COALESCE(o.started_at,clock_timestamp()),attempts=o.attempts+1,lease_token=$4,lease_until=clock_timestamp()+($5::int*interval '1 second') FROM ready r WHERE o.tenant_id=r.tenant_id AND o.operation_id=r.operation_id RETURNING o.operation_id,o.task_id,o.tenant_id AS tenant,o.collective_id AS collective,o.state,o.execution_contract,o.result,o.error,o.request_hash,o.attempts,o.lease_token,o.lease_until`,[principal.tenant,principal.collective,maxAttempts,randomUUID(),leaseSeconds])).rows[0];
  });
  if(!claimed)return false;
  const token=claimed.lease_token!;
  try {
   const contract=requireSupportedExecutionContract(claimed.execution_contract);
   const result=await this.run(structuredClone(principal),contract);
   await this.storage.transaction(principal.tenant,client=>client.query("UPDATE task_operations SET state='succeeded',result=$4,completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND collective_id=$2 AND operation_id=$3 AND state='running' AND lease_token=$5 AND lease_until>clock_timestamp()",[principal.tenant,principal.collective,claimed.operation_id,result,token]));
  }catch(error){
   if(error instanceof TaskError&&error.message==='Execution contract drift'){
    await this.storage.transaction(principal.tenant,client=>client.query("UPDATE task_operations SET state='failed',error='Execution contract drift',completed_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND collective_id=$2 AND operation_id=$3 AND state='running' AND lease_token=$4 AND lease_until>clock_timestamp()",[principal.tenant,principal.collective,claimed.operation_id,token]));
   }else await this.storage.transaction(principal.tenant,client=>client.query("UPDATE task_operations SET state=CASE WHEN attempts >= $4 THEN 'failed' ELSE 'queued' END,error=CASE WHEN attempts >= $4 THEN 'Task failed' ELSE NULL END,completed_at=CASE WHEN attempts >= $4 THEN clock_timestamp() ELSE NULL END,lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND collective_id=$2 AND operation_id=$3 AND state='running' AND lease_token=$5 AND lease_until>clock_timestamp()",[principal.tenant,principal.collective,claimed.operation_id,maxAttempts,token]));
  }
  return true;
 }
 async get(principal:Principal,id:string):Promise<Operation>{
  if(!principal.scopes.includes('tasks:read'))throw new TaskError(403,'Insufficient scope');
  if(!/^[a-f0-9-]{36}$/i.test(id))throw new TaskError(404,'Not found');
  const rows=await this.storage.transaction(principal.tenant,async client=>(await client.query<Operation>(`SELECT ${columns} FROM task_operations WHERE collective_id=$1 AND (operation_id=$2 OR task_id=$2)`,[principal.collective,id])).rows);
  if(!rows[0])throw new TaskError(404,'Not found');return rows[0];
 }
}
