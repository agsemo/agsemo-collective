import test from 'node:test';
import assert from 'node:assert/strict';
import {createApp} from '../src/server.mts';
test('HTTP demo serves evidence and rejects cross-origin writes',async()=>{
 const server=createApp();await new Promise(resolve=>server.listen(0,'127.0.0.1',resolve));
 const base=`http://127.0.0.1:${server.address().port}`;
 try {
  assert.equal((await fetch(base+'/')).status,200);
  const script=await fetch(base+'/app.js');assert.equal(script.status,200);assert.match(script.headers.get('content-type'),/javascript/);assert.match(await script.text(),/parseReport/);
  const response=await fetch(base+'/api/demo',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  assert.equal(response.status,200);assert.equal((await response.json()).checks.transfer,true);
  assert.equal((await fetch(base+'/api/demo',{method:'POST',headers:{origin:'https://example.com','content-type':'application/json'},body:'{}'})).status,403);
 }finally{await new Promise(resolve=>server.close(resolve));}
});
