import type {Credential} from '../src/identity.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {assertBindAllowed,createApp} from '../src/server.mts';
import {currentExecutionContract} from '../src/task-contract.mts';
test('HTTP demo serves evidence and rejects cross-origin writes',async()=>{
 const server=createApp();await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const base=`http://127.0.0.1:${address.port}`;
 try {
  assert.equal((await fetch(base+'/')).status,200);
  const script=await fetch(base+'/app.js');assert.equal(script.status,200);assert.match(script.headers.get('content-type')??'',/javascript/);assert.match(await script.text(),/parseReport/);
  const response=await fetch(base+'/api/demo',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  assert.equal(response.status,200);assert.equal((await response.json()).checks.transfer,true);
  assert.equal((await fetch(base+'/api/demo',{method:'POST',headers:{origin:'https://example.com','content-type':'application/json'},body:'{}'})).status,403);
  assert.equal((await fetch(base+'/api/demo',{method:'POST',headers:{host:'attacker.example',origin:'https://attacker.example','content-type':'application/json'},body:'{}'})).status,403);
  assert.equal((await fetch(base+'/api/demo',{method:'POST',headers:{origin:base,'content-type':'application/json'},body:'{}'})).status,200);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('scoped HTTP task API accepts once and hides operations from other tenants',async()=>{
 const credentials:Credential[]=['a','b'].map(tenant=>({token:tenant.repeat(32),expiresAt:'2999-01-01',principal:{tenant,collective:'team',agent:'worker',scopes:['tasks:read','tasks:write']}}));
 const server=createApp({credentials});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const base=`http://127.0.0.1:${address.port}`;
 try {
  const request={method:'POST',headers:{authorization:'Bearer '+credentials[0].token,'content-type':'application/json','idempotency-key':'task-1'},body:JSON.stringify({kind:'inventory-transfer'})};
  assert.equal((await fetch(base+'/v1/tasks',{...request,headers:{...request.headers,origin:'https://attacker.example','idempotency-key':'blocked'}})).status,403);
  const response=await fetch(base+'/v1/tasks',request);assert.equal(response.status,202);const op=await response.json();
  assert.deepEqual(op.execution_contract,currentExecutionContract());
  assert.equal((await (await fetch(base+'/v1/tasks',request)).json()).operation_id,op.operation_id);
  assert.equal((await fetch(base+'/v1/operations/'+op.operation_id,{headers:{authorization:'Bearer '+credentials[1].token}})).status,404);
  assert.equal((await fetch(base+'/v1/tasks',{...request,headers:{'content-type':'application/json'}})).status,401);
  let result;
  for(let i=0;i<100;i++){result=await (await fetch(base+'/v1/operations/'+op.operation_id,{headers:{authorization:request.headers.authorization}})).json();if(result.state==='succeeded'||result.state==='failed')break;await new Promise(resolve=>setTimeout(resolve,10));}
  assert.equal(result.state,'succeeded');assert.equal(result.result.capsule.scope.tenant,'a');
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('exposed execution routes fail closed and require their explicit scope',async()=>{
 const credentials:Credential[]=[
  {token:'d'.repeat(32),expiresAt:'2999-01-01',principal:{tenant:'a',collective:'team',agent:'demo',scopes:['execution:demo']}},
  {token:'s'.repeat(32),expiresAt:'2999-01-01',principal:{tenant:'a',collective:'team',agent:'scenario',scopes:['execution:scenario']}},
  {token:'t'.repeat(32),expiresAt:'2999-01-01',principal:{tenant:'a',collective:'team',agent:'tasks',scopes:['tasks:read','tasks:write']}},
 ];
 assert.throws(()=>createApp({limits:{concurrency:0}}));
 assert.throws(()=>assertBindAllowed('0.0.0.0',[], 'https://collective.example'));
 assert.throws(()=>assertBindAllowed('0.0.0.0',credentials));
 assert.doesNotThrow(()=>assertBindAllowed('127.0.0.1',[]));
 assert.doesNotThrow(()=>assertBindAllowed('0.0.0.0',credentials,'https://collective.example'));
 const server=createApp({credentials,executionRequired:true,trustedOrigin:'https://collective.example',limits:{concurrency:1}});
 await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();assert.ok(address&&typeof address!=='string');const base=`http://127.0.0.1:${address.port}`;
 const post=(path:string,headers:Record<string,string>={},body='{}')=>fetch(base+path,{method:'POST',headers:{'content-type':'application/json',...headers},body});
 try {
  assert.equal((await post('/api/demo')).status,401);
  assert.equal((await post('/api/demo',{authorization:'Bearer '+'t'.repeat(32)})).status,401);
  assert.equal((await post('/api/scenario',{authorization:'Bearer '+'d'.repeat(32)})).status,401);
  assert.equal((await post('/api/demo',{authorization:'Bearer '+'d'.repeat(32),origin:'not a url'})).status,403);
  assert.equal((await post('/api/demo',{authorization:'Bearer '+'d'.repeat(32),origin:'https://attacker.example'})).status,403);
  assert.equal((await fetch(base+'/api/demo',{method:'POST',headers:{host:'attacker.example',origin:'https://collective.example',authorization:'Bearer '+'d'.repeat(32),'content-type':'application/json'},body:'{}'})).status,403);
  assert.equal((await post('/api/demo',{authorization:'Bearer '+'d'.repeat(32)})).status,200);
  const mixed=await Promise.all([post('/api/demo',{authorization:'Bearer '+'d'.repeat(32)}),post('/api/scenario',{authorization:'Bearer '+'s'.repeat(32)})]);
  assert.ok(mixed.some(response=>response.status===503));
  assert.ok(mixed.every(response=>response.status===200||response.status===503));
  assert.equal((await post('/api/scenario',{authorization:'Bearer '+'s'.repeat(32)})).status,200);
  assert.equal((await post('/api/demo',{authorization:'Bearer '+'d'.repeat(32)},' '.repeat(1025))).status,413);
  assert.equal((await post('/api/demo',{authorization:'Bearer '+'d'.repeat(32)},'xx')).status,400);
  assert.equal((await post('/api/demo',{authorization:'Bearer '+'d'.repeat(32)},'[]')).status,400);
  const limited=createApp({executionRequired:false,limits:{requestsPerWindow:1}});
  await new Promise<void>(resolve=>limited.listen(0,'127.0.0.1',resolve));
  const limitedAddress=limited.address();assert.ok(limitedAddress&&typeof limitedAddress!=='string');
  try {const url=`http://127.0.0.1:${limitedAddress.port}/api/demo`;const request=()=>fetch(url,{method:'POST',headers:{'content-type':'application/json'},body:'{}'});assert.equal((await request()).status,200);assert.equal((await request()).status,429);} finally {await new Promise(resolve=>limited.close(resolve));}
 } finally {await new Promise(resolve=>server.close(resolve));}
});
