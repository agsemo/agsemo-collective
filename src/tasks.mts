import {createHash,randomUUID} from 'node:crypto';
import type {Principal} from './identity.mts';
import {isRecord} from './wire.mts';
export class TaskError extends Error {status:number;constructor(status:number,message:string){super(message);this.status=status;}}
interface TaskOperation {operation_id:string;task_id:string;tenant:string;collective:string;state:'queued'|'running'|'succeeded'|'failed';result?:unknown;error?:string}
export class TaskService {
 private operations=new Map<string,TaskOperation>();
 private requests=new Map<string,{hash:string;operation:TaskOperation}>();
 constructor(privateRun:(principal:Principal)=>Promise<unknown>){this.run=privateRun;}
 private run:(principal:Principal)=>Promise<unknown>;
 submit(principal:Principal,key:string|undefined,payload:unknown):TaskOperation {
  if(!principal.scopes.includes('tasks:write'))throw new TaskError(403,'Insufficient scope');
  if(!key||key.length>200)throw new TaskError(400,'Idempotency-Key required');
  const index=JSON.stringify([principal.tenant,principal.collective,key]),hash=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const prior=this.requests.get(index);
  if(prior){if(prior.hash!==hash)throw new TaskError(409,'IDEMPOTENCY_CONFLICT');return structuredClone(prior.operation);}
  if(!isRecord(payload)||payload.kind!=='inventory-transfer'||Object.keys(payload).some(k=>k!=='kind'))throw new TaskError(400,'Unsupported task payload');
  if(this.operations.size>=10000)throw new TaskError(503,'Task capacity reached');
  const operation:TaskOperation={operation_id:randomUUID(),task_id:randomUUID(),tenant:principal.tenant,collective:principal.collective,state:'queued'};
  this.operations.set(operation.operation_id,operation);this.requests.set(index,{hash,operation});
  const identity=structuredClone(principal);
  setImmediate(()=>{operation.state='running';void this.run(identity).then(result=>{operation.result=result;operation.state='succeeded';},()=>{operation.error='Task failed';operation.state='failed';});});
  return structuredClone(operation);
 }
 get(principal:Principal,id:string):TaskOperation {
  if(!principal.scopes.includes('tasks:read'))throw new TaskError(403,'Insufficient scope');
  const op=this.operations.get(id)??[...this.operations.values()].find(o=>o.task_id===id);
  if(!op||op.tenant!==principal.tenant||op.collective!==principal.collective)throw new TaskError(404,'Not found');
  return structuredClone(op);
 }
}
