import test from 'node:test';
import assert from 'node:assert/strict';
import {buildFamilyRequests,executeFamilyProposal,familyDefinition,familySystemPrompt,generateFamilyTasks,type FamilyId} from '../src/model-pair-families.mts';

const familyIds:FamilyId[]=['cursor-pagination','schema-transformation','rate-limited-read'];

test('held-out family fixtures are deterministic, stratified, and separately hashed',()=>{
 const a=generateFamilyTasks(10,41),b=generateFamilyTasks(10,41);
 assert.deepEqual(a,b);assert.equal(a.length,30);
 for(const family of familyIds){const tasks=a.filter(t=>t.family===family);assert.equal(tasks.length,10);assert.equal(new Set(tasks.map(t=>t.digest)).size,10);}
});

test('native family procedures pass independent family oracles',async()=>{
 for(const task of generateFamilyTasks(10,73)){
  const result=await executeFamilyProposal(task,familyDefinition(task.family).procedure);
  assert.equal(result.success,true,`${task.family}/${task.id}: ${result.reason}`);
  assert.ok(result.calls>0);
 }
});

test('rate-limit workflow fails closed when the retry token is wrong',async()=>{
 const task=generateFamilyTasks(1,9).find(t=>t.family==='rate-limited-read')!;
 const bad=structuredClone(familyDefinition(task.family).procedure);
 const retry=bad.steps[2] as any;
 retry.steps[1].steps[0].params.object.resume_token={literal:'forged'};
 await assert.rejects(()=>executeFamilyProposal(task,bad));
});

test('paired family requests hold common generation conditions and exclude fixture/oracle data',()=>{
 for(const task of generateFamilyTasks(1,101)){
  const procedure=familyDefinition(task.family).procedure;
  const requests=buildFamilyRequests({task,procedure,model:'fake:1',pairIndex:2});
  const a=requests.no_capsule,b=requests.text_memory,c=requests.verified_capsule;
  assert.deepEqual(a.options,b.options);assert.deepEqual(a.options,c.options);
  assert.equal(a.options.seed,44);assert.equal(a.model,b.model);assert.equal(a.model,c.model);
  assert.notEqual(a.messages[1]?.content,b.messages[1]?.content);assert.ok(c.messages[1]?.content.includes(JSON.stringify(procedure)));
  assert.ok(b.messages[1]?.content.includes('Supplemental context:'));assert.ok(c.messages[1]?.content.includes('Supplemental context:'));assert.equal(JSON.stringify([b,c]).includes('unverified'),false);assert.equal(JSON.stringify([b,c]).includes('Verified procedure context'),false);
  for(const request of [a,b,c]){
   const text=JSON.stringify(request);assert.equal(text.includes(JSON.stringify(task.fixture)),false);assert.equal(text.includes(JSON.stringify(task.oracle)),false);assert.equal(text.includes(task.id),false);
  }
  assert.ok(familySystemPrompt(task.family).includes(Object.keys(familyDefinition(task.family).registry(task,()=>{}))[0]!));
 }
});

test('verifier rejects incorrect family outputs',()=>{
 for(const family of familyIds){
  const task=generateFamilyTasks(1,17).find(t=>t.family===family)!;
  assert.deepEqual(familyDefinition(family).verify(task,{}),{passed:false,reason:'independent-oracle-mismatch'});
 }
});
