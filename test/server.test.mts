import type {Credential} from '../src/identity.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/server.mts';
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
 }finally{await new Promise(resolve=>server.close(resolve));}
});
test('scoped HTTP task API accepts once and hides operations from other tenants',async()=>{
 const credentials:Credential[]=['a','b'].map(tenant=>({token:tenant.repeat(32),expiresAt:'2999-01-01',principal:{tenant,collective:'team',agent:'worker',scopes:['tasks:read','tasks:write']}}));
 const server=createApp({credentials});await new Promise<void>(resolve=>server.listen(0,'127.0.0.1',resolve));
 const address=server.address();assert.ok(address&&typeof address!=='string');
 const base=`http://127.0.0.1:${address.port}`;
 try {
  const request={method:'POST',headers:{authorization:'Bearer '+credentials[0].token,'content-type':'application/json','idempotency-key':'task-1'},body:JSON.stringify({kind:'inventory-transfer'})};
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
