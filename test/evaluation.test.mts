import test from 'node:test';
import assert from 'node:assert/strict';
import {generateHeldOutTasks,evaluatePaired} from '../src/evaluation.mts';
import {executeProcedure,inventoryProcedure} from '../src/runtime.mts';
type Solver=Parameters<typeof evaluatePaired>[0]['solveWithoutMemory'];
test('30 paired cases keep source and oracle outside solver inputs',async()=>{
 const solve:Solver=async(task,{registry,limits})=>{
  assert.equal(Reflect.get(task,'items'),undefined);assert.equal(Reflect.get(task,'oracle'),undefined);
  return executeProcedure({capsule:inventoryProcedure(50),input:{category:task.category},registry,limits});
 };
 const result=await evaluatePaired({solveWithoutMemory:solve,solveWithMemory:solve});
 assert.equal(result.tasks,30);assert.equal(result.pairedSuccessDelta,0);
 assert.equal(result.taskSuccessRate.withMemory,1);assert.equal(result.modelClaims,false);
 assert.equal(result.connectorCalls.withMemory,result.connectorCalls.withoutMemory);
 assert.equal(result.monetaryCost,null);
});
test('failed cases retain actual calls and zero-success ratio is undefined',async()=>{
 const fail:Solver=async(task,{registry})=>{await registry['inventory.list']({cursor:null});throw Error('failed');};
 const result=await evaluatePaired({solveWithoutMemory:fail,solveWithMemory:fail,tasks:generateHeldOutTasks(2)});
 assert.equal(result.connectorCalls.withMemory,2);assert.equal(result.callsPerVerifiedSuccess.withMemory,null);
});
