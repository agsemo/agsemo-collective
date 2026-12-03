import {readFile,realpath,stat} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {basename,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseRecordedJson,runRecordedReuse} from '../src/recorded-reuse.mts';
import type {CoordinatorTask} from '../src/coordinator.mts';
import {CoordinatorDiagnosticError,emitFailureReceipt,newTaskId,stageForFailureCode,type DiagnosticStage} from '../src/coordinator-diagnostics.mts';

const usage='Usage: node scripts/recorded-reuse.mts STATE.json TASK.json [PURCHASE.json AUTONOMOUS.json]';
async function inputFile(path:string):Promise<Buffer>{const info=await stat(path);if(!info.isFile()||info.size<1||info.size>2*1024*1024)throw Error('Input must be a regular file no larger than 2 MiB');return readFile(path);}
async function outputPath(path:string):Promise<string>{const absolute=resolve(path);try{return await realpath(absolute);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return resolve(await realpath(dirname(absolute)),basename(absolute));}}
export async function main(args:string[]=process.argv.slice(2)):Promise<void>{
 const taskId=newTaskId();let taskInputSha256:string|null=null,stage:DiagnosticStage='arguments';
 try{
  if(args.length!==2&&args.length!==4)throw Error(usage);
  const [stateArg,taskArg,purchaseArg,autonomousArg]=args;
  stage='task_read';const taskBytes=await inputFile(taskArg!);taskInputSha256=createHash('sha256').update(taskBytes).digest('hex');
  stage='task_parse';const rawTask=parseRecordedJson(taskBytes,'Task');
  if(!rawTask||typeof rawTask!=='object'||Array.isArray(rawTask))throw Error('Task must be a JSON object');
  const statePath=resolve(stateArg!),taskPath=await realpath(taskArg!);
  const inputs=[taskPath];let purchaseBytes:Buffer|undefined,autonomousBytes:Buffer|undefined;
  if(purchaseArg&&autonomousArg){stage='evidence_read';purchaseBytes=await inputFile(purchaseArg);autonomousBytes=await inputFile(autonomousArg);inputs.push(await realpath(purchaseArg),await realpath(autonomousArg));}
  stage='state_path';const target=await outputPath(statePath);if(inputs.includes(target))throw Error('Coordinator state path must not overwrite an evidence input');
  stage='coordinator';const result=await runRecordedReuse({statePath,task:rawTask as CoordinatorTask,diagnosticTaskId:taskId,taskInputSha256,...(purchaseBytes&&autonomousBytes?{purchaseBytes,autonomousBytes}:{})});
  const output={status:result.task.status,task_id:result.task.taskId,capsule_digest:result.task.capsuleDigest??null,procedure_digest:result.task.procedureDigest??null,acquisition_calls:result.task.acquisitionCalls,purchase_calls:result.task.purchaseCalls,purchase_provenance:result.task.purchaseProvenance,output_count:result.task.records.length,revision:result.task.revision,evidence_verification:result.verification===null?'reused-from-local-state':'verified'};
  process.stdout.write(`${JSON.stringify(output)}\n`);
  if(result.task.status!=='verified'&&result.task.status!=='reused'){
   const refused=result.task.status==='refused',failureStage=refused?null:stageForFailureCode(result.task.failureCode);emitFailureReceipt({taskId,taskInputSha256,stage:refused?'refusal':failureStage??'coordinator',errorCode:refused?'refused':'execution_failed',failureStage});process.exitCode=1;
  }
 }catch(error){
  const diagnostic=error instanceof CoordinatorDiagnosticError?error.diagnostic:undefined;
  const stageName:string=stage,code=stageName==='evidence_parse'||stageName==='evidence_validation'?'evidence_invalid':stageName==='state_load'||stageName==='state_reload'||stageName==='state_path'?'state_unavailable':stageName==='task_parse'?'invalid_input':stageName==='task_read'||stageName==='evidence_read'?'input_unavailable':'internal_error';emitFailureReceipt({taskId,taskInputSha256,stage:diagnostic?.stage??stage,errorCode:diagnostic?.error_code??code,failureStage:diagnostic?.failure_stage??null,diagnosticPersistenceStage:diagnostic?.diagnostic_persistence_stage??null,commitState:diagnostic?.commit_state??null});process.exitCode=1;
 }
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main();
