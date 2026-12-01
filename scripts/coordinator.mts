import {readFile,stat} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {SyntheticInventoryCoordinator,AtomicFileCoordinatorStore,type CoordinatorTask,type AcquisitionResult} from '../src/coordinator.mts';
import type {Procedure} from '../src/runtime.mts';

const usage='Usage: node scripts/coordinator.mts STATE.json TASK.json [PROCEDURE.json]';
async function jsonFile(path:string):Promise<unknown>{
 const info=await stat(path);if(!info.isFile()||info.size>2*1024*1024)throw Error('Input JSON must be a regular file no larger than 2 MiB');
 return JSON.parse(await readFile(path,'utf8'));
}
async function main():Promise<void>{
 const [statePath,taskPath,procedurePath,...extra]=process.argv.slice(2);
 if(!statePath||!taskPath||extra.length)throw Error(usage);
 const rawTask=await jsonFile(taskPath);if(!rawTask||typeof rawTask!=='object'||Array.isArray(rawTask))throw Error('Task JSON must be an object');
 const task=rawTask as CoordinatorTask;
 let supplied:Procedure|undefined;
 if(procedurePath){const rawProcedure=await jsonFile(procedurePath);if(!rawProcedure||typeof rawProcedure!=='object'||Array.isArray(rawProcedure))throw Error('Procedure JSON must be an object');supplied=rawProcedure as Procedure;}
 const coordinator=new SyntheticInventoryCoordinator({access:{tenant:'local-operator',collective:'synthetic-inventory'},store:new AtomicFileCoordinatorStore(statePath),...(supplied?{acquireProcedure:async()=>({procedure:supplied!,origin:'operator-supplied'} as AcquisitionResult)}:{})});
 const result=await coordinator.run(task);process.stdout.write(`${JSON.stringify(result)}\n`);
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main();
