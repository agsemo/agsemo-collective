import {readFile,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {SyntheticInventoryCoordinator,AtomicFileCoordinatorStore,type CoordinatorTask,type AcquisitionResult} from '../src/coordinator.mts';
import type {Procedure} from '../src/runtime.mts';
import {CoordinatorDiagnosticError,emitFailureReceipt,newTaskId,stageForFailureCode,type DiagnosticStage} from '../src/coordinator-diagnostics.mts';

const usage='Usage: node scripts/coordinator.mts STATE.json TASK.json [PROCEDURE.json]';
async function jsonFile(path:string):Promise<unknown>{
 const info=await stat(path);if(!info.isFile()||info.size>2*1024*1024)throw Error('Input JSON must be a regular file no larger than 2 MiB');
 return JSON.parse(await readFile(path,'utf8'));
}
async function main():Promise<void>{
 const taskId=newTaskId();let taskInputSha256:string|null=null,stage:DiagnosticStage='arguments';
 try{
 const [statePath,taskPath,procedurePath,...extra]=process.argv.slice(2);
 if(!statePath||!taskPath||extra.length)throw Error(usage);
 stage='task_read';const taskInfo=await stat(taskPath);if(!taskInfo.isFile()||taskInfo.size>2*1024*1024)throw Error('Input JSON must be a regular file no larger than 2 MiB');const taskBytes=await readFile(taskPath);taskInputSha256=createHash('sha256').update(taskBytes).digest('hex');
 stage='task_parse';const rawTask=JSON.parse(taskBytes.toString('utf8'));if(!rawTask||typeof rawTask!=='object'||Array.isArray(rawTask))throw Error('Task JSON must be an object');
 const task=rawTask as CoordinatorTask;
 let supplied:Procedure|undefined;
 if(procedurePath){stage='procedure_read';const rawProcedure=await jsonFile(procedurePath);stage='procedure_parse';if(!rawProcedure||typeof rawProcedure!=='object'||Array.isArray(rawProcedure))throw Error('Procedure JSON must be an object');supplied=rawProcedure as Procedure;}
 const coordinator=new SyntheticInventoryCoordinator({access:{tenant:'local-operator',collective:'synthetic-inventory'},store:new AtomicFileCoordinatorStore(statePath),...(supplied?{acquireProcedure:async()=>({procedure:supplied!,origin:'operator-supplied'} as AcquisitionResult)}:{})});
 stage='coordinator';const result=await coordinator.run(task,taskId,taskInputSha256??undefined);process.stdout.write(`${JSON.stringify(result)}\n`);
 if(result.status==='failed'||result.status==='refused'){const refused=result.status==='refused',failureStage=refused?null:stageForFailureCode(result.failureCode);emitFailureReceipt({taskId,taskInputSha256,stage:refused?'refusal':failureStage??'coordinator',errorCode:refused?'refused':'execution_failed',failureStage});process.exitCode=1;}
 }catch(error){const diagnostic=error instanceof CoordinatorDiagnosticError?error.diagnostic:undefined,stageName:string=stage;const code=stageName==='task_parse'||stageName==='procedure_parse'?'invalid_input':stageName==='task_read'||stageName==='procedure_read'?'input_unavailable':stageName==='state_path'?'state_unavailable':'internal_error';emitFailureReceipt({taskId,taskInputSha256,stage:diagnostic?.stage??stage,errorCode:diagnostic?.error_code??code,failureStage:diagnostic?.failure_stage??null,diagnosticPersistenceStage:diagnostic?.diagnostic_persistence_stage??null,commitState:diagnostic?.commit_state??null});process.exitCode=1;}
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main();
