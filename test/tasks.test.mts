import type {Principal} from '../src/identity.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {TaskService,TaskError} from '../src/tasks.mts';
import {identityResolver} from '../src/identity.mts';
const principal:Principal={tenant:'a',collective:'team',agent:'worker',scopes:['tasks:read','tasks:write']};
test('task retries share one operation and never cross identity boundaries',async()=>{
 let calls=0;const tasks=new TaskService(async()=>{calls++;return {verified:true};});
 const op=tasks.submit(principal,'key',{kind:'inventory-transfer'});
 assert.equal(tasks.submit(principal,'key',{kind:'inventory-transfer'}).operation_id,op.operation_id);
 assert.throws(()=>tasks.submit(principal,'key',{kind:'changed'}),e=>e instanceof TaskError&&e.status===409);
 assert.throws(()=>tasks.get({...principal,tenant:'other'},op.operation_id),e=>e instanceof TaskError&&e.status===404);
 assert.throws(()=>tasks.get({...principal,collective:'other'},op.operation_id),e=>e instanceof TaskError&&e.status===404);
 assert.throws(()=>tasks.submit({...principal,scopes:[]},'new',{kind:'inventory-transfer'}),e=>e instanceof TaskError&&e.status===403);
 await new Promise(resolve=>setImmediate(resolve));await new Promise(resolve=>setImmediate(resolve));
 assert.equal(calls,1);assert.equal(tasks.get(principal,op.task_id).state,'succeeded');
});
test('credentials expire and caller mutations do not alter identity',()=>{
 const credential={token:'a-token-with-at-least-24-characters',principal:structuredClone(principal),expiresAt:'2999-01-01'};
 const resolver=identityResolver([credential]);credential.principal.tenant='forged';
 assert.equal(resolver('Bearer '+credential.token)?.tenant,'a');
 assert.equal(resolver('Bearer wrong'),null);
 assert.equal(identityResolver([{...credential,expiresAt:'2000-01-01'}])('Bearer '+credential.token),null);
});
