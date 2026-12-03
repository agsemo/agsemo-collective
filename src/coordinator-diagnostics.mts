import {randomUUID} from 'node:crypto';

export const DIAGNOSTIC_STAGES = [
 'arguments','task_read','task_parse','procedure_read','procedure_parse','evidence_read','evidence_parse','evidence_validation',
 'state_path','state_load','task_validation','acquisition','procedure_validation','runtime','checker','admission','state_save','state_reload','refusal','coordinator',
] as const;
export type DiagnosticStage=typeof DIAGNOSTIC_STAGES[number];
export type DiagnosticCommitState='not_committed'|'unknown'|null;
export type DiagnosticErrorCode='invalid_input'|'input_unavailable'|'evidence_invalid'|'state_unavailable'|'execution_failed'|'refused'|'persistence_failed'|'internal_error';
export interface FailureReceipt {
 schema_version:1;event_id:string;task_id:string|null;task_input_sha256:string|null;stage:DiagnosticStage;error_code:DiagnosticErrorCode;
 failure_stage:DiagnosticStage|null;diagnostic_persistence_stage:DiagnosticStage|null;commit_state:DiagnosticCommitState;
}
export interface DiagnosticContext {taskId?:string|null;taskInputSha256?:string|null;stage?:DiagnosticStage;failureStage?:DiagnosticStage|null;diagnosticPersistenceStage?:DiagnosticStage|null;commitState?:DiagnosticCommitState;errorCode?:DiagnosticErrorCode}

export class CoordinatorDiagnosticError extends Error {
 readonly diagnostic:Omit<FailureReceipt,'schema_version'|'event_id'>;
 constructor(context:DiagnosticContext,options?:ErrorOptions,message='Coordinator operation failed'){super(message,options);this.name='CoordinatorDiagnosticError';this.diagnostic={task_id:context.taskId??null,task_input_sha256:context.taskInputSha256??null,stage:context.stage??'coordinator',error_code:context.errorCode??'execution_failed',failure_stage:context.failureStage??null,diagnostic_persistence_stage:context.diagnosticPersistenceStage??null,commit_state:context.commitState??null};}
}

export function newTaskId():string{return randomUUID() as string;}
const stageSet=new Set<string>(DIAGNOSTIC_STAGES),errorCodes=new Set<string>(['invalid_input','input_unavailable','evidence_invalid','state_unavailable','execution_failed','refused','persistence_failed','internal_error']);
const UUID=/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export function failureReceipt(context:DiagnosticContext):FailureReceipt{return {schema_version:1,event_id:randomUUID(),task_id:typeof context.taskId==='string'&&UUID.test(context.taskId)?context.taskId:null,task_input_sha256:typeof context.taskInputSha256==='string'&&/^[a-f0-9]{64}$/.test(context.taskInputSha256)?context.taskInputSha256:null,stage:typeof context.stage==='string'&&stageSet.has(context.stage)?context.stage:'coordinator',error_code:typeof context.errorCode==='string'&&errorCodes.has(context.errorCode)?context.errorCode:'internal_error',failure_stage:typeof context.failureStage==='string'&&stageSet.has(context.failureStage)?context.failureStage:null,diagnostic_persistence_stage:typeof context.diagnosticPersistenceStage==='string'&&stageSet.has(context.diagnosticPersistenceStage)?context.diagnosticPersistenceStage:null,commit_state:context.commitState==='not_committed'||context.commitState==='unknown'?context.commitState:null};}
export function emitFailureReceipt(context:DiagnosticContext,stream:NodeJS.WriteStream=process.stderr):void{stream.write(`${JSON.stringify(failureReceipt(context))}\n`);}

export function stageForFailureCode(code:string|undefined):DiagnosticStage{return code==='admission_failed'?'admission':code==='checker_failed'||code==='oracle_failed'?'checker':code==='runtime_failed'?'runtime':code==='procedure_invalid'?'procedure_validation':'acquisition';}
