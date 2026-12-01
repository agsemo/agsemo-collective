import {createHash,randomUUID} from 'node:crypto';
import type {Principal} from './identity.mts';
import {MemoryStorage} from './storage.mts';
import {TaskError} from './tasks.mts';
import {isRecord} from './wire.mts';
interface Operation {operation_id:string;task_id:string;tenant:string;collective:string;state:'queued'|'running'|'succeeded'|'failed';result?:unknown;error?:string;request_hash:string}
const columns='operation_id,task_id,tenant_id AS tenant,collective_id AS collective,state,result,error,request_hash';
export class DurableTaskService {
 private storage:MemoryStorage;
 private run:(principal:Principal)=>Promise<unknown>;
 constructor(storage:MemoryStorage,run:(principal:Principal)=>Promise<unknown>){this.storage=storage;this.run=run;}
 async submit(principal:Principal,key:string|undefined,payload:unknown):Promise<Operation>{
  if(!principal.scopes.includes('tasks:write'))throw new TaskError(403,'Insufficient scope');
  if(!key||key.length>200)throw new TaskError(400,'Idempotency-Key required');
  const encoded=JSON.stringify(payload);if(encoded===undefined)throw new TaskError(400,'Invalid JSON');
  const hash=createHash('sha256').update(encoded).digest('hex');
  const op=await this.storage.transaction(principal.tenant,async client=>{
   const prior=await client.query<Operation>(`SELECT ${columns} FROM task_operations WHERE collective_id=$1 AND idempotency_key=$2`,[principal.collective,key]);
   if(prior.rows[0]){if(prior.rows[0].request_hash!==hash)throw new TaskError(409,'IDEMPOTENCY_CONFLICT');return prior.rows[0];}
   if(!isRecord(payload)||payload.kind!=='inventory-transfer'||Object.keys(payload).some(k=>k!=='kind'))throw new TaskError(400,'Unsupported task payload');
   await client.query(`INSERT INTO task_operations(tenant_id,collective_id,operation_id,task_id,idempotency_key,request_hash,state) VALUES($1,$2,$3,$4,$5,$6,'queued') ON CONFLICT(tenant_id,collective_id,idempotency_key) DO NOTHING`,[principal.tenant,principal.collective,randomUUID(),randomUUID(),key,hash]);
   const result=await client.query<Operation>(`SELECT ${columns} FROM task_operations WHERE collective_id=$1 AND idempotency_key=$2`,[principal.collective,key]);
   if(result.rows[0].request_hash!==hash)throw new TaskError(409,'IDEMPOTENCY_CONFLICT');return result.rows[0];
  });
  if(op.state==='queued')setImmediate(()=>{void this.execute(principal,op.operation_id).catch(()=>{/* A failed write leaves a visible running operation for reconciliation */});});
  return op;
 }
 private async execute(principal:Principal,id:string):Promise<void>{
  const claimed=await this.storage.transaction(principal.tenant,client=>client.query("UPDATE task_operations SET state='running',started_at=clock_timestamp() WHERE operation_id=$1 AND collective_id=$2 AND state='queued'",[id,principal.collective]));
  if(claimed.rowCount!==1)return;
  try {
   const result=await this.run(structuredClone(principal));
   await this.storage.transaction(principal.tenant,client=>client.query("UPDATE task_operations SET state='succeeded',result=$2,completed_at=clock_timestamp() WHERE operation_id=$1 AND state='running'",[id,result]));
  }catch{
   await this.storage.transaction(principal.tenant,client=>client.query("UPDATE task_operations SET state='failed',error='Task failed',completed_at=clock_timestamp() WHERE operation_id=$1 AND state='running'",[id]));
  }
 }
 async get(principal:Principal,id:string):Promise<Operation>{
  if(!principal.scopes.includes('tasks:read'))throw new TaskError(403,'Insufficient scope');
  if(!/^[a-f0-9-]{36}$/i.test(id))throw new TaskError(404,'Not found');
  const rows=await this.storage.transaction(principal.tenant,async client=>(await client.query<Operation>(`SELECT ${columns} FROM task_operations WHERE collective_id=$1 AND (operation_id=$2 OR task_id=$2)`,[principal.collective,id])).rows);
  if(!rows[0])throw new TaskError(404,'Not found');return rows[0];
 }
}
