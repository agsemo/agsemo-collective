import type {Json,Registry,Limits} from './runtime.mts';
type Solver=(task:{id:string;category:string;contractVersion:string},context:{registry:Registry;limits:Partial<Limits>})=>Promise<{result:Json}>;
import {createHash} from 'node:crypto';
import {createInventoryFixture,inventoryRegistry,verifyInventoryResult} from './runtime.mts';

// Fixture suite covers cursor pagination variants, not independent task families
export function generateHeldOutTasks(count=30) {
 if(!Number.isSafeInteger(count)||count<1||count>1000)throw Error('Invalid case count');
 return Array.from({length:count},(_,i)=>({id:`heldout-${i}`,pageSize:1+i%8,category:['fire','water','earth'][i%3],items:Array.from({length:5+(i*7)%41},(_,j)=>({id:`case-${i}-item-${j}`,category:['fire','water','earth'][j%3],value:(i*31+j*17)%997}))}));
}
export async function evaluatePaired({solveWithoutMemory,solveWithMemory,tasks=generateHeldOutTasks(),limits={maxToolCalls:100,maxSteps:1000}}:{solveWithoutMemory:Solver;solveWithMemory:Solver;tasks?:ReturnType<typeof generateHeldOutTasks>;limits?:Partial<Limits>&{maxToolCalls:number}}) {
 if(typeof solveWithoutMemory!=='function'||typeof solveWithMemory!=='function'||!tasks.length)throw Error('Solvers and cases required');
 const pairs:Array<{taskId:string;digest:string;base:{success:boolean;calls:number};memory:{success:boolean;calls:number}}>=[];
 for(const source of tasks){
  const task={id:source.id,category:source.category,contractVersion:'v1'};
  async function run(solver:Solver){
   let calls=0;
   const connectors=inventoryRegistry(createInventoryFixture({items:source.items,pageSize:source.pageSize}));
   const registry=Object.fromEntries(Object.entries(connectors).map(([name,fn])=>[name,async (params:Json)=>{if(calls>=limits.maxToolCalls)throw Error('Tool budget exceeded');calls++;return fn(params);} ]));
   try {
    const result=await solver(structuredClone(task),{registry,limits:structuredClone(limits)});
    const verified=verifyInventoryResult({result:{category:task.category,records:result.result},sourceItems:source.items,category:task.category});
    return {success:verified.passed,calls};
   }catch{return {success:false,calls};}
  }
  const base=await run(solveWithoutMemory),memory=await run(solveWithMemory);
  pairs.push({taskId:task.id,digest:createHash('sha256').update(JSON.stringify(source)).digest('hex'),base,memory});
 }
 const totals=(side:'base'|'memory')=>({successes:pairs.filter(p=>p[side].success).length,calls:pairs.reduce((s,p)=>s+p[side].calls,0)});
 const base=totals('base'),memory=totals('memory'),n=pairs.length;
 return {kind:'synthetic-fixture-callbacks',modelClaims:false,taskFamilies:['cursor-pagination'],tasks:n,pairedSuccessDelta:(memory.successes-base.successes)/n,negativeTransferRate:pairs.filter(p=>p.base.success&&!p.memory.success).length/n,taskSuccessRate:{withoutMemory:base.successes/n,withMemory:memory.successes/n},connectorCalls:{withoutMemory:base.calls,withMemory:memory.calls},callsPerVerifiedSuccess:{withoutMemory:base.successes?base.calls/base.successes:null,withMemory:memory.successes?memory.calls/memory.successes:null},monetaryCost:null,limitations:['Author acquisition, model and operating costs are not measured','Single task family, not a generalization result'],pairs};
}
