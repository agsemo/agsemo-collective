import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {buildPairRequests,runModelPairPilot} from '../src/model-pair.mts';
import {generateHeldOutTasks} from '../src/evaluation.mts';

const example=await readFile(new URL('../examples/model-procedure.json',import.meta.url),'utf8'),procedure=JSON.parse(example),task=generateHeldOutTasks(1)[0]!;

test('paired prompts differ only by frozen procedure context and expose no fixture rows',()=>{
 const pair=buildPairRequests({task,procedure,model:'fake:1',pairIndex:0}),without=pair.no_capsule,withCapsule=pair.with_capsule;
 assert.equal(without.model,withCapsule.model);assert.deepEqual(without.options,withCapsule.options);assert.equal(without.format,withCapsule.format);
 assert.equal(without.messages[0]?.content,withCapsule.messages[0]?.content);assert.ok(withCapsule.messages[1]?.content.includes(JSON.stringify(procedure)));
 assert.equal(without.messages[1]?.content.includes(JSON.stringify(procedure)),false);
 for(const body of [without,withCapsule]){const serialized=JSON.stringify(body);assert.equal(serialized.includes(JSON.stringify(task.items)),false);assert.equal(task.items.some(item=>serialized.includes(item.id)),false);assert.equal(serialized.includes('pageSize'),false);assert.equal(serialized.includes('expectedRecords'),false);assert.equal(serialized.includes('oracle'),false);}
 assert.equal(without.options.seed,42);assert.equal(buildPairRequests({task,procedure,model:'fake:1',pairIndex:2}).no_capsule.options.seed,44);
});

test('pilot alternates arm order and retains terminal rejected output and per arm usage',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-')),output=join(root,'run');let chatCalls=0;const calls:string[]=[];
 const fakeFetch:typeof fetch=async(input,init)=>{
  const url=String(input);calls.push(url);
  if(url.endsWith('/api/tags'))return new Response(JSON.stringify({models:[{name:'fake:1',model:'fake:1',digest:'abc'}]}));
  chatCalls++;const body=JSON.parse(String(init?.body)) as {messages:Array<{content:string}>};const hasProcedure=body.messages[1]!.content.includes('Verified procedure context');
  if(!hasProcedure&&chatCalls===1)return new Response(JSON.stringify({model:'fake:1',done:true,message:{content:'not a DSL procedure'},prompt_eval_count:11,eval_count:3,total_duration:100,load_duration:10}));
  const response={model:'fake:1',done:true,message:{content:example},prompt_eval_count:11,total_duration:100,load_duration:10,...(chatCalls===3?{}:{eval_count:7})};return new Response(JSON.stringify(response));
 };
 try{
  const report=await runModelPairPilot({output,count:2,model:'fake:1',fetcher:fakeFetch});assert.equal(report.status,'completed');assert.equal(report.pairs_completed,2);
  assert.deepEqual((report.pairs as Array<{order:string[]}>).map(pair=>pair.order),[['no_capsule','with_capsule'],['with_capsule','no_capsule']]);
  const pair=(report.pairs as Array<{arms:Record<string,Record<string,unknown>>}>)[0]!;assert.equal(pair.arms.no_capsule!.state,'procedure_rejected');assert.equal(pair.arms.with_capsule!.success,true);
  const usage=(report.usage as {by_arm:Record<string,Record<string,unknown>>}).by_arm;assert.equal(usage.no_capsule!.prompt_tokens,22);assert.equal(usage.with_capsule!.completion_tokens,null);assert.equal(usage.with_capsule!.observed_completion_tokens_lower_bound,7);
  assert.equal((report.summary as Record<string,unknown>).denominator,2);assert.equal((report.summary as Record<string,unknown>).monetary_cost_usd,null);
  assert.deepEqual(JSON.parse(await readFile(join(output,'report.json'),'utf8')),report);
  assert.equal(JSON.parse(await readFile(join(output,'pair-01-no_capsule','result.json'),'utf8')).state,'procedure_rejected');
  const author=JSON.parse(await readFile(join(output,'author-check.json'),'utf8'));assert.equal(author.sha256.length,64);assert.ok(author.harness_duration_ms>=0);assert.equal(author.original_model_generation_tokens,null);assert.ok(author.report.checks.transfer);
  assert.equal(JSON.parse(await readFile(join(output,'frozen-procedure.json'),'utf8')).steps.length,procedure.steps.length);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('missing usage remains unknown and uncertain completion stops before another arm',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-timeout-')),output=join(root,'run');let posts=0;
 const fakeFetch:typeof fetch=async(input)=>{if(String(input).endsWith('/api/tags'))return new Response(JSON.stringify({models:[{name:'fake:1',digest:'abc'}]}));posts++;return new Response(JSON.stringify({model:'fake:1',done:false,message:{content:''}}));};
 try{
  const report=await runModelPairPilot({output,count:2,model:'fake:1',fetcher:fakeFetch});assert.equal(posts,1);assert.equal(report.status,'incomplete_uncertain_completion');assert.equal(report.pairs_completed,0);
  const first=(report.pairs as Array<{arms:Record<string,Record<string,unknown>>}>)[0]!.arms.no_capsule!;assert.equal(first.state,'incomplete_unknown');
  assert.deepEqual(JSON.parse(await readFile(join(output,'report.json'),'utf8')),report);
  const use=(report.usage as {by_arm:Record<string,Record<string,unknown>>}).by_arm.no_capsule!;assert.equal(use.prompt_tokens,null);assert.equal(use.observed_prompt_tokens_lower_bound,0);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('model identity mismatch invalidates the run and preserves its response',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-id-')),output=join(root,'run');
 const fakeFetch:typeof fetch=async(input)=>String(input).endsWith('/api/tags')?new Response(JSON.stringify({models:[{name:'fake:1',digest:'abc'}]})):new Response(JSON.stringify({model:'other:1',done:true,message:{content:example},prompt_eval_count:1,eval_count:1,total_duration:1,load_duration:1}));
 try{const report=await runModelPairPilot({output,count:1,model:'fake:1',fetcher:fakeFetch});assert.equal(report.status,'incomplete_model_identity_mismatch');assert.equal((report.pairs as Array<{arms:Record<string,Record<string,unknown>>}>)[0]!.arms.no_capsule!.identity_valid,false);assert.ok(await readFile(join(output,'pair-01-no_capsule','response.txt')));}
 finally{await rm(root,{recursive:true,force:true});}
});


test('uncertain second-arm transport stops later pairs and catalog changes invalidate comparison',async()=>{
 for(const mode of ['second-arm-transport','changed-catalog'] as const){
  const root=await mkdtemp(join(tmpdir(),'model-pair-boundary-')),output=join(root,'run');let posts=0,tags=0;
  const fakeFetch:typeof fetch=async input=>{
   if(String(input).endsWith('/api/tags')){tags++;return new Response(JSON.stringify({models:[{name:'fake:1',digest:mode==='changed-catalog'&&tags>1?'changed':'original'}]}));}
   posts++;
   if(mode==='second-arm-transport'&&posts===2)throw Error('Connection reset after dispatch');
   return new Response(JSON.stringify({model:'fake:1',done:true,message:{content:example},prompt_eval_count:3,eval_count:4,total_duration:10}));
  };
  try{
   const report=await runModelPairPilot({output,count:mode==='second-arm-transport'?2:1,model:'fake:1',fetcher:fakeFetch});
   assert.equal(posts,2);assert.equal(report.comparison_valid,false);
   if(mode==='second-arm-transport'){
    assert.equal(report.status,'incomplete_uncertain_transport');assert.equal(report.pairs_completed,0);assert.equal((report.summary as Record<string,unknown>).denominator,0);
    assert.equal(JSON.parse(await readFile(join(output,'pair-01-with_capsule','result.json'),'utf8')).state,'request_failed_unknown');
   }else{assert.equal(report.status,'invalidated_model_changed_or_unavailable');assert.equal(report.model_digest_unchanged,false);}
  }finally{await rm(root,{recursive:true,force:true});}
 }
});
