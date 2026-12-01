import test from 'node:test';import assert from 'node:assert/strict';import {createInventoryFixture,executeProcedure,executeInventoryProcedure,verifyInventoryResult} from '../src/runtime.mts';
test('DSL paginates, transfers full records and verifies independently',async()=>{const sourceItems=[{id:'a',category:'fire',value:1},{id:'b',category:'water',value:2},{id:'c',category:'fire',value:3}];const out=await executeInventoryProcedure({api:createInventoryFixture({items:sourceItems,pageSize:1}),category:'fire'});assert.equal(out.trace.calls,4);assert.ok(Array.isArray(out.result));assert.equal(out.result.length,2);assert.equal(verifyInventoryResult({result:{category:'fire',records:out.result},sourceItems,category:'fire'}).passed,true);});
test('static budget catches impossible cycle before connector runs',async()=>{let calls=0;const api={list:async()=>{calls++;return{data:[],next_cursor:null,version:"v1"}}};await assert.rejects(executeInventoryProcedure({api,category:'x',maxPages:3,maxToolCalls:2}),/Static tool-call/);assert.equal(calls,0);});
test('rejects unknown operations, missing pagination cursor and exhausted loop',async()=>{await assert.rejects(executeProcedure({capsule:{steps:[{op:'eval'}]}}));const api={list:async()=>({data:[]})};
// @ts-expect-error Deliberately malformed connector response tests runtime validation
await assert.rejects(executeInventoryProcedure({api,category:'x',maxPages:1}),/Missing/);});
test('allowlist and arbitrary code rejection',async()=>{await assert.rejects(executeProcedure({capsule:{steps:[{op:'call',operation_id:'evil',params:{literal:{}},save_as:'x'},{op:'return',value:{literal:1}}]},registry:{}}),/allowlisted/);});
test('verifier checks entire records',()=>{const source=[{id:'a',category:'fire',value:2}];assert.equal(verifyInventoryResult({result:{category:'fire',records:[{id:'a',category:'fire',value:99}]},sourceItems:source,category:'fire'}).passed,false);});
test('rejects invalid limits and oversized connector output',async()=>{
 const capsule={steps:[{op:'call',operation_id:'x',save_as:'p'},{op:'return',value:{ref:['results','p']}}]};
 await assert.rejects(executeProcedure({capsule,limits:{maxToolCalls:Infinity}}),/finite/);
 await assert.rejects(executeProcedure({capsule,registry:{x:()=>Array(100).fill('large')},limits:{maxItems:2}}),/item budget/);
 await assert.rejects(executeProcedure({capsule,registry:{x:()=>({data:'x'.repeat(2000)})},limits:{maxBytes:1000}}),/byte budget/);
});
test('validates every operation before the first connector call',async()=>{
 let calls=0;
 await assert.rejects(executeProcedure({capsule:{steps:[{op:'call',operation_id:'safe',save_as:'p'},{op:'call',operation_id:'shell',save_as:'q'},{op:'return',value:1}]},registry:{safe:()=>{calls++;return 1;}}}),/allowlisted/);
 assert.equal(calls,0);
});
test('rejects nested missing params and nonterminal returns',async()=>{
 await assert.rejects(executeProcedure({capsule:{steps:[{op:'call',operation_id:'x',save_as:'p',params:{object:{cursor:{ref:['state','absent']}}}},{op:'return',value:1}]},registry:{x:()=>1}}),/Missing/);
 await assert.rejects(executeProcedure({capsule:{steps:[{op:'return',value:1},{op:'set',name:'x',value:2}]}}),/final/);
});
test('adds safe operation and target context to missing-reference and append failures',async()=>{
 const missing={steps:[{op:'call',operation_id:'x',save_as:'page',params:{object:{token:{ref:['state','secret']}}}},{op:'return',value:1}]};
 await assert.rejects(executeProcedure({capsule:missing,registry:{x:()=>1}}),e=>e instanceof Error&&/Missing/.test(e.message)&&/op=call save_as=page/.test(e.message)&&!/secret/.test(e.message));
 const append={steps:[{op:'set',name:'rows',value:{literal:'not-an-array'}},{op:'append',name:'rows',value:{literal:[]}}, {op:'return',value:1}]};
 await assert.rejects(executeProcedure({capsule:append}),/append requires arrays: target state array is not initialized .*op=append name=rows/);
});

test('validates late predicates and reference syntax before calling any connector',async()=>{
 let calls=0;
 for(const tail of [
  {op:'assert',test:{predicate:{eq:[1,1]}}},
  {op:'assert',test:{eq:[1]}},
  {op:'return',value:{ref:['state.buffer']}},
  {op:'return',value:{literal:1,ref:['input','x']}}
 ]) {
  const steps:unknown[]=[{op:'call',operation_id:'x',save_as:'p'},tail];
  if(tail.op!=='return')steps.push({op:'return',value:{literal:1}});
  await assert.rejects(executeProcedure({capsule:{steps},registry:{x:()=>{calls++;return 1;}}}),/predicate|operands|ref path|wrapper/);
 }
 assert.equal(calls,0);
});
