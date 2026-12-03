import {isRecord} from './wire.mts';
import {TaskError} from './task-error.mts';

export interface ExecutionContract {
 schema_version:1;
 task_kind:'inventory-transfer';
 environment:{domain:'inventory';contract_version:'v1';contract_digest:'inventory-cursor-snapshot-v1';runner_fingerprint:'bounded-dsl-v1';capability_fingerprint:'inventory-read-filter-v1';read_write_class:'read-only'};
 policy_ref:{id:'inventory-transfer-policy';version:1;digest:'bc6e8f049652bc84a9ad07aebe362b65ae719d199613eac7fa5e1fa6a9e35249'};
}

const canonical:ExecutionContract={
 schema_version:1,
 task_kind:'inventory-transfer',
 environment:{domain:'inventory',contract_version:'v1',contract_digest:'inventory-cursor-snapshot-v1',runner_fingerprint:'bounded-dsl-v1',capability_fingerprint:'inventory-read-filter-v1',read_write_class:'read-only'},
 policy_ref:{id:'inventory-transfer-policy',version:1,digest:'bc6e8f049652bc84a9ad07aebe362b65ae719d199613eac7fa5e1fa6a9e35249'}
};

function freezeDeep<T>(value:T):T {
 if(value&&typeof value==='object'){
  Object.freeze(value);
  for(const child of Object.values(value as Record<string,unknown>))freezeDeep(child);
 }
 return value;
}
const supported=freezeDeep(canonical);

export function currentExecutionContract():ExecutionContract {
 return structuredClone(supported);
}

export function resolveExecutionContract(payload:unknown):ExecutionContract {
 if(!isRecord(payload)||payload.kind!=='inventory-transfer')throw new TaskError(400,'Unsupported task payload');
 const allowed=new Set(['kind','execution_contract']);
 if(Object.keys(payload).some(key=>!allowed.has(key)))throw new TaskError(400,'Unsupported task payload');
 if(payload.execution_contract===undefined)return currentExecutionContract();
 if(!isRecord(payload.execution_contract)||!sameContract(payload.execution_contract,supported))throw new TaskError(400,'Unsupported execution contract');
 return currentExecutionContract();
}

export function isSupportedExecutionContract(value:unknown):value is ExecutionContract {
 return isRecord(value)&&sameContract(value,supported);
}

function sameContract(a:Record<string,unknown>,b:ExecutionContract):boolean {
 return stableJson(a)===stableJson(b);
}

function stableJson(value:unknown):string {
 if(Array.isArray(value))return `[${value.map(stableJson).join(',')}]`;
 if(value&&typeof value==='object')return `{${Object.keys(value).sort().map(key=>`${JSON.stringify(key)}:${stableJson((value as Record<string,unknown>)[key])}`).join(',')}}`;
 return JSON.stringify(value);
}

export function requireSupportedExecutionContract(value:unknown):ExecutionContract {
 if(!isSupportedExecutionContract(value))throw new TaskError(409,'Execution contract drift');
 return currentExecutionContract();
}
