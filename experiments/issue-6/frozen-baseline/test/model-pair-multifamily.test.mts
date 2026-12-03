import test from 'node:test';
import assert from 'node:assert/strict';
import {mkdtemp,readFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {createHash} from 'node:crypto';
import {balancedArmOrder,runMultiFamilyPilot,verifyFrozenSnapshot} from '../src/model-pair-multifamily.mts';
import {familyDefinition,generateFamilyTasks,type FamilyId} from '../src/model-pair-families.mts';

const protocol=new URL('../preregistration-v1.md',import.meta.url),digest=(s:string)=>createHash('sha256').update(s).digest('hex');
const model='qwen2.5-coder:7b',modelDigest='dae161e27b0e90dd1856c8bb3209201fd6736d8eb66298e75ed87571486f4364';
const familyOf=(text:string):FamilyId=>text.includes('schema canonical-v2')?'schema-transformation':text.includes('rate-limited read-only API')?'rate-limited-read':'cursor-pagination';

test('three-arm order balances six permutations per family',()=>{
 for(let familyIndex=0;familyIndex<3;familyIndex++){
  const counts=new Map<string,number>();for(let i=0;i<30;i++){const order=balancedArmOrder(i,familyIndex).join(',');counts.set(order,(counts.get(order)??0)+1);}
  assert.equal(counts.size,6);assert.ok([...counts.values()].every(n=>n===5));
 }
});

test('frozen base, dirty paths, hashes and protocol entries are enforced as one snapshot',async()=>{
 const text=await readFile(protocol,'utf8'),entries=[...text.matchAll(/`((?:src|test|scripts)\/[^`]+)` SHA-256 `([a-f0-9]{64})`/g)],files=Object.fromEntries(entries.map(match=>[match[1]!,match[2]!]));
 const paths=[...Object.keys(files),'preregistration-v1.md','node_modules'].map(path=>`?? ${path}`).join('\n');
 assert.ok(entries.length>=5);assert.doesNotThrow(()=>verifyFrozenSnapshot({revision:'52df87c70d99056464007727a23aa661bfa8e1a0',status:paths,files,protocolText:text}));
 assert.throws(()=>verifyFrozenSnapshot({revision:'other',status:paths,files,protocolText:text}),/Base source revision/);
 assert.throws(()=>verifyFrozenSnapshot({revision:'52df87c70d99056464007727a23aa661bfa8e1a0',status:`${paths}\n?? extra.ts`,files,protocolText:text}),/dirty paths/);
 const broken={...files,'src/model-pair-families.mts':'0'.repeat(64)};assert.throws(()=>verifyFrozenSnapshot({revision:'52df87c70d99056464007727a23aa661bfa8e1a0',status:paths,files:broken,protocolText:text}),/source hash mismatch/);
});

test('frozen run records three fair arms, every failure denominator and hashed artifacts',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-three-arm-')),output=join(root,'run');let chats=0,tags=0;const requests:any[]=[];
 const fakeFetch:typeof fetch=async(input,init)=>{
  const url=String(input);if(url.endsWith('/api/tags')){tags++;return new Response(JSON.stringify({models:[{name:model,model,digest:modelDigest}]}));}
  chats++;const request=JSON.parse(String(init?.body));requests.push(request);const user=request.messages[1].content as string,family=familyOf(user),procedure=familyDefinition(family).procedure;
  return new Response(JSON.stringify({model,done:true,message:{content:JSON.stringify(procedure)},prompt_eval_count:20,eval_count:10,total_duration:40}));
 };
 try{
  const protocolText=await readFile(protocol,'utf8'),result=await runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(protocolText),fetcher:fakeFetch});
  assert.equal(chats,90);assert.equal(tags,2);assert.equal(result.status,'completed');assert.equal(result.comparison_valid,true);
  const pairs=result.pairs as Array<any>;assert.equal(pairs.length,30);
  for(const arm of ['no_memory','text_memory','verified_capsule'])assert.deepEqual((result.by_arm as any)[arm],{intent_to_treat_denominator:30,successes:30,success_rate:1,paired_complete_denominator:30,paired_complete_count:30});
  const byFamily=new Map<string,Map<string,number>>();
  const allOrders=new Map<string,number>();for(const pair of pairs){const key=pair.order.join(','),orders=byFamily.get(pair.family)??new Map<string,number>();orders.set(key,(orders.get(key)??0)+1);byFamily.set(pair.family,orders);allOrders.set(key,(allOrders.get(key)??0)+1);assert.equal(Object.values(pair.arms).length,3);}
  for(const orders of byFamily.values()){assert.equal(orders.size,6);assert.ok([...orders.values()].every(n=>n===1||n===2));}
  assert.equal(allOrders.size,6);assert.ok([...allOrders.values()].every(n=>n===5));
  assert.equal(allOrders.size,6);assert.ok([...allOrders.values()].every(n=>n===5));
  for(let i=0;i<requests.length;i+=3){const same=requests.slice(i,i+3);assert.equal(same.length,3);assert.equal(same[0].model,same[1].model);assert.deepEqual(same[0].options,same[1].options);assert.deepEqual(same[0].messages[0],same[1].messages[0]);}
  const request=JSON.parse(await readFile(join(output,'pair-01-no_memory','request.json'),'utf8'));
  const task=generateFamilyTasks(10,20261203).find(t=>t.id===request.task_id)!;
  assert.equal(request.fixture_provided,false);assert.equal(request.oracle_provided,false);assert.equal(JSON.stringify(request.request).includes(JSON.stringify(task.fixture)),false);assert.equal(JSON.stringify(request.request).includes(JSON.stringify(task.oracle)),false);
  const hashes=JSON.parse(await readFile(join(output,'sha256.json'),'utf8'));assert.ok(hashes.files.some((f:any)=>f.path==='pair-01-no_memory/response.txt'));assert.ok(hashes.files.some((f:any)=>f.path==='pair-30-verified_capsule/result.json'));
 }finally{await rm(root,{recursive:true,force:true});}
});

test('protocol mismatch refuses before creating output or issuing any request',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-protocol-')),output=join(root,'run');let calls=0;
 try{await assert.rejects(()=>runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:'0'.repeat(64),fetcher:async()=>{calls++;return new Response('{}');}}),/Preregistration SHA-256 mismatch/);assert.equal(calls,0);}
 finally{await rm(root,{recursive:true,force:true});}
});

test('uncertain model response stops the run and retains attempt evidence',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-stop-')),output=join(root,'run');let chats=0;
 const fakeFetch:typeof fetch=async input=>String(input).endsWith('/api/tags')?new Response(JSON.stringify({models:[{name:model,digest:modelDigest}]})):(chats++,new Response(JSON.stringify({model,done:false,message:{content:''}})));
 try{const protocolText=await readFile(protocol,'utf8'),result=await runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(protocolText),fetcher:fakeFetch});assert.equal(chats,1);assert.equal(result.status,'incomplete');assert.equal((result.pairs as any[]).length,1);assert.equal((result.pairs as any[])[0].arms.no_memory.state,'incomplete_unknown');assert.ok(await readFile(join(output,'pair-01-no_memory','response.txt')));assert.equal((result.by_arm as any).no_memory.intent_to_treat_denominator,30);assert.equal((result.by_arm as any).no_memory.successes,0);}
 finally{await rm(root,{recursive:true,force:true});}
});

test('non-2xx response is a retained terminal failure and is never executed',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-http-')),output=join(root,'run');let chats=0;
 const fakeFetch:typeof fetch=async(input,init)=>{if(String(input).endsWith('/api/tags'))return new Response(JSON.stringify({models:[{name:model,digest:modelDigest}]}));chats++;const req=JSON.parse(String(init?.body)),family=familyOf(req.messages[1].content),procedure=familyDefinition(family).procedure,body={model,done:true,message:{content:JSON.stringify(procedure)},prompt_eval_count:2,eval_count:1,total_duration:3};return chats===1?new Response(JSON.stringify(body),{status:429}):new Response(JSON.stringify(body));};
 try{const p=await readFile(protocol,'utf8'),result=await runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch});assert.equal(chats,90);assert.equal((result.pairs as any[])[0].arms.no_memory.state,'http_error');assert.equal((result.pairs as any[])[0].arms.no_memory.connector_calls,0);assert.equal((result.by_arm as any).no_memory.successes,29);}
 finally{await rm(root,{recursive:true,force:true});}
});

test('parse rejection and verifier failure remain distinct terminal outcomes',async()=>{
 for(const [name,content,state] of [['parse','not a procedure','procedure_rejected'],['oracle','{"steps":[{"op":"return","value":{"literal":[]}}]}','failed_verification']] as const){
  const root=await mkdtemp(join(tmpdir(),`model-pair-${name}-`)),output=join(root,'run');let chats=0;
  const fakeFetch:typeof fetch=async(input,init)=>{if(String(input).endsWith('/api/tags'))return new Response(JSON.stringify({models:[{name:model,digest:modelDigest}]}));chats++;if(chats===1)return new Response(JSON.stringify({model,done:true,message:{content},prompt_eval_count:2,eval_count:1,total_duration:3}));const req=JSON.parse(String(init?.body)),procedure=familyDefinition(familyOf(req.messages[1].content)).procedure;return new Response(JSON.stringify({model,done:true,message:{content:JSON.stringify(procedure)},prompt_eval_count:2,eval_count:1,total_duration:3}));};
  try{const p=await readFile(protocol,'utf8'),result=await runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch});assert.equal(chats,90);assert.equal((result.pairs as any[])[0].arms.no_memory.state,state);}
  finally{await rm(root,{recursive:true,force:true});}
 }
});

test('pinned model digest mismatch refuses before any model request or holdout artifact',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-digest-')),output=join(root,'run');let chats=0;
 const fakeFetch:typeof fetch=async input=>String(input).endsWith('/api/tags')?new Response(JSON.stringify({models:[{name:model,digest:'wrong'}]})):(chats++,new Response('{}'));
 try{const p=await readFile(protocol,'utf8');await assert.rejects(()=>runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch}),/Pinned model digest mismatch/);assert.equal(chats,0);await assert.rejects(()=>readFile(join(output,'manifest.json')));}
 finally{await rm(root,{recursive:true,force:true});}
});

test('model digest change after a request invalidates the run',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-digest-after-')),output=join(root,'run');let chats=0,tags=0;
 const fakeFetch:typeof fetch=async input=>{if(String(input).endsWith('/api/tags')){tags++;return new Response(JSON.stringify({models:[{name:model,digest:tags===1?modelDigest:'changed'}]}));}chats++;return new Response(JSON.stringify({model,done:false,message:{content:''}}));};
 try{const p=await readFile(protocol,'utf8'),result=await runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch});assert.equal(chats,1);assert.equal(result.comparison_valid,false);assert.equal(result.model_digest_unchanged,false);assert.equal(result.status,'incomplete');}
 finally{await rm(root,{recursive:true,force:true});}
});

test('response artifact write failure falls back to invalid marker with raw response and stops',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-artifact-failure-')),output=join(root,'run');let chats=0,failed=false;
 const fakeFetch:typeof fetch=async input=>{if(String(input).endsWith('/api/tags'))return new Response(JSON.stringify({models:[{name:model,digest:modelDigest}]}));chats++;return new Response(JSON.stringify({model,done:true,message:{content:'{}'}}));};
 const artifactWriter=async(path:string,contents:string)=>{if(path.endsWith('/response.txt')&&!failed){failed=true;throw Error('simulated disk write failure');}await (await import('node:fs/promises')).writeFile(path,contents,{flag:'wx'});};
 try{const p=await readFile(protocol,'utf8'),result=await runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch,artifactWriter});assert.equal(chats,1);assert.equal(result.comparison_valid,false);const pair=(result.pairs as any[])[0];assert.equal(pair.arms.no_memory.state,'evidence_write_failed_unknown');const marker=JSON.parse(await readFile(join(output,'pair-01-no_memory','evidence-failure.json'),'utf8'));assert.match(marker.raw_response,/simulated|"done":true/);assert.equal(marker.state,'invalid_unknown');}
 finally{await rm(root,{recursive:true,force:true});}
});

test('manifest write failure leaves fallback evidence and sends no chat requests',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-manifest-write-failure-')),output=join(root,'run');let chats=0;
 const fakeFetch:typeof fetch=async input=>String(input).endsWith('/api/tags')?new Response(JSON.stringify({models:[{name:model,digest:modelDigest}]})):(chats++,new Response('{}'));
 const artifactWriter=async(path:string,contents:string)=>{if(path.endsWith('/manifest.json'))throw Error('simulated manifest failure');await (await import('node:fs/promises')).writeFile(path,contents,{flag:'wx'});};
 try{const p=await readFile(protocol,'utf8');await assert.rejects(()=>runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch,artifactWriter}),/no model requests sent/);assert.equal(chats,0);const marker=JSON.parse(await readFile(join(output,'evidence-failure-run-manifest.json'),'utf8'));assert.equal(marker.status,'invalid_unknown');}
 finally{await rm(root,{recursive:true,force:true});}
});

test('when both primary and fallback sinks fail, stderr records that evidence is not durable',async()=>{
 const root=await mkdtemp(join(tmpdir(),'model-pair-total-sink-failure-')),output=join(root,'run');let chats=0,diagnostic='';const original=process.stderr.write;
 const fakeFetch:typeof fetch=async input=>String(input).endsWith('/api/tags')?new Response(JSON.stringify({models:[{name:model,digest:modelDigest}]})):(chats++,new Response('{}'));
 const artifactWriter=async()=>{throw Error('simulated total sink failure');};
 try{process.stderr.write=((chunk:unknown)=>{diagnostic+=String(chunk);return true;}) as typeof process.stderr.write;const p=await readFile(protocol,'utf8');await assert.rejects(()=>runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch,artifactWriter}),/no model requests sent/);assert.equal(chats,0);assert.match(diagnostic,/persisted fallback could not be guaranteed/);}
 finally{process.stderr.write=original;await rm(root,{recursive:true,force:true});}
});

test('pair, final report, and SHA manifest write failures each leave invalid fallback evidence',async()=>{
 for(const [target,expectedChats] of [['pair-01.json',3],['report.json',90],['sha256.json',90]] as const){
  const root=await mkdtemp(join(tmpdir(),`model-pair-${target.replaceAll('.','-')}-`)),output=join(root,'run');let chats=0,failed=false;
  const fakeFetch:typeof fetch=async(input,init)=>{if(String(input).endsWith('/api/tags'))return new Response(JSON.stringify({models:[{name:model,digest:modelDigest}]}));chats++;const req=JSON.parse(String(init?.body)),procedure=familyDefinition(familyOf(req.messages[1].content)).procedure;return new Response(JSON.stringify({model,done:true,message:{content:JSON.stringify(procedure)},prompt_eval_count:2,eval_count:1,total_duration:3}));};
  const artifactWriter=async(path:string,contents:string)=>{if(path.endsWith(`/${target}`)&&!failed){failed=true;throw Error(`simulated ${target} failure`);}await (await import('node:fs/promises')).writeFile(path,contents,{flag:'wx'});};
  try{const p=await readFile(protocol,'utf8'),result=await runMultiFamilyPilot({output,protocolPath:protocol.pathname,protocolSha256:digest(p),fetcher:fakeFetch,artifactWriter});assert.equal(chats,expectedChats);assert.equal(result.comparison_valid,false);assert.equal(result.status,'incomplete');const markerPath=join(output,`evidence-failure-${target}.json`);const marker=JSON.parse(await readFile(markerPath,'utf8'));assert.equal(marker.status,'invalid_unknown');assert.equal(marker.failed_path,target);}
  finally{await rm(root,{recursive:true,force:true});}
 }
});
