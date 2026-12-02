import {readFile,realpath,stat} from 'node:fs/promises';
import {basename,dirname,resolve} from 'node:path';
import {fileURLToPath} from 'node:url';
import {parseRecordedJson,runRecordedReuse} from '../src/recorded-reuse.mts';
import {CoordinatorPersistenceError,type CoordinatorTask} from '../src/coordinator.mts';

const usage='Usage: node scripts/recorded-reuse.mts STATE.json TASK.json [PURCHASE.json AUTONOMOUS.json]';
async function inputFile(path:string):Promise<Buffer>{const info=await stat(path);if(!info.isFile()||info.size<1||info.size>2*1024*1024)throw Error('Input must be a regular file no larger than 2 MiB');return readFile(path);}
async function outputPath(path:string):Promise<string>{const absolute=resolve(path);try{return await realpath(absolute);}catch(error){if((error as NodeJS.ErrnoException).code!=='ENOENT')throw error;return resolve(await realpath(dirname(absolute)),basename(absolute));}}
export async function main(args:string[]=process.argv.slice(2)):Promise<void>{
 if(args.length!==2&&args.length!==4)throw Error(usage);
 const [stateArg,taskArg,purchaseArg,autonomousArg]=args;
 const taskBytes=await inputFile(taskArg!),rawTask=parseRecordedJson(taskBytes,'Task');
 if(!rawTask||typeof rawTask!=='object'||Array.isArray(rawTask))throw Error('Task must be a JSON object');
 const statePath=resolve(stateArg!),taskPath=await realpath(taskArg!);
 const inputs=[taskPath];let purchaseBytes:Buffer|undefined,autonomousBytes:Buffer|undefined;
 if(purchaseArg&&autonomousArg){purchaseBytes=await inputFile(purchaseArg);autonomousBytes=await inputFile(autonomousArg);inputs.push(await realpath(purchaseArg),await realpath(autonomousArg));}
 const target=await outputPath(statePath);if(inputs.includes(target))throw Error('Coordinator state path must not overwrite an evidence input');
 const result=await runRecordedReuse({statePath,task:rawTask as CoordinatorTask,...(purchaseBytes&&autonomousBytes?{purchaseBytes,autonomousBytes}:{})});
 const output={status:result.task.status,task_id:result.task.taskId,capsule_digest:result.task.capsuleDigest??null,procedure_digest:result.task.procedureDigest??null,acquisition_calls:result.task.acquisitionCalls,purchase_calls:result.task.purchaseCalls,purchase_provenance:result.task.purchaseProvenance,output_count:result.task.records.length,revision:result.task.revision,evidence_verification:result.verification===null?'reused-from-local-state':'verified'};
 process.stdout.write(`${JSON.stringify(output)}\n`);
 if(result.task.status!=='verified'&&result.task.status!=='reused')process.exitCode=1;
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))main().catch(error=>{if(error instanceof CoordinatorPersistenceError)process.stderr.write(`${JSON.stringify({error:'coordinator_persistence_failed',commit_state:error.commitState})}\n`);else process.stderr.write('recorded reuse failed: evidence validation or local coordinator execution failed\n');process.exitCode=1;});
