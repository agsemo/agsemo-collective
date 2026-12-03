import {createHash,randomUUID} from 'node:crypto';
import type {Principal} from './identity.mts';
import {TaskError} from './task-error.mts';
import {resolveExecutionContract,requireSupportedExecutionContract,type ExecutionContract} from './task-contract.mts';
export {TaskError} from './task-error.mts';
interface TaskOperation {operation_id:string;task_id:string;tenant:string;collective:string;state:'queued'|'running'|'succeeded'|'failed';execution_contract:ExecutionContract;result?:unknown;error?:string}
export class TaskService {
 private operations=new Map<string,TaskOperation>();
 private requests=new Map<string,{hash:string;operation:TaskOperation}>();
 constructor(privateRun:(principal:Principal,contract?:ExecutionContract)=>Promise<unknown>){this.run=privateRun;}
 private run:(principal:Principal,contract?:ExecutionContract)=>Promise<unknown>;
 submit(principal:Principal,key:string|undefined,payload:unknown):TaskOperation {
  if(!principal.scopes.includes('tasks:write'))throw new TaskError(403,'Insufficient scope');
  if(!key||key.length>200)throw new TaskError(400,'Idempotency-Key required');
  const index=JSON.stringify([principal.tenant,principal.collective,key]);
  // Preserve the established wire-JSON hash: key order and legacy payload bytes remain identity-significant.
  const hash=createHash('sha256').update(JSON.stringify(payload)).digest('hex');
  const prior=this.requests.get(index);
  if(prior){if(prior.hash!==hash)throw new TaskError(409,'IDEMPOTENCY_CONFLICT');return structuredClone(prior.operation);}
  const contract=resolveExecutionContract(payload);
  if(this.operations.size>=10000)throw new TaskError(503,'Task capacity reached');
  const operation:TaskOperation={operation_id:randomUUID(),task_id:randomUUID(),tenant:principal.tenant,collective:principal.collective,state:'queued',execution_contract:contract};
  this.operations.set(operation.operation_id,operation);this.requests.set(index,{hash,operation});
  const identity=structuredClone(principal);
  setImmediate(()=>{operation.state='running';void Promise.resolve().then(()=>this.run(identity,requireSupportedExecutionContract(operation.execution_contract))).then(result=>{operation.result=result;operation.state='succeeded';},error=>{operation.error=error instanceof TaskError&&error.message==='Execution contract drift'?'Execution contract drift':'Task failed';operation.state='failed';});});
  return structuredClone(operation);
 }
 get(principal:Principal,id:string):TaskOperation {
  if(!principal.scopes.includes('tasks:read'))throw new TaskError(403,'Insufficient scope');
  const op=this.operations.get(id)??[...this.operations.values()].find(o=>o.task_id===id);
  if(!op||op.tenant!==principal.tenant||op.collective!==principal.collective)throw new TaskError(404,'Not found');
  return structuredClone(op);
 }
}
