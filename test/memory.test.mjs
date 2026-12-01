import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import {signCapsule,verifyCapsule,CollectiveMemory,isApplicable} from '../src/memory.mjs';
const context=()=>({domain:'inventory',contract_digest:'digest-1',contract_version:'v1',runner_fingerprint:'runner-1',capability_fingerprint:'read-only',conditions:['cursor']});
function fixture(privateKey){return signCapsule({kind:'procedure',capsule_id:'capsule-1',version:1,scope:{tenant:'tenant-a',collective:'team-a'},environment:{domain:'inventory',contract_digest:'digest-1',contract_version:'v1',runner_fingerprint:'runner-1',capability_fingerprint:'read-only'},applicability:{domain:'inventory',required_conditions:['cursor'],forbidden_conditions:['write']},validity:{expires_at:'2999-01-01T00:00:00.000Z'},provenance_roots:['trace:1'],procedure:{steps:[{op:'return',value:{literal:[]}}]}},privateKey,'trusted');}
test('signature, tenant isolation, applicability, expiry and lifecycle',()=>{
 const {privateKey,publicKey}=generateKeyPairSync('ed25519'), cap=fixture(privateKey), keys=new Map([['trusted',publicKey]]);
 assert.equal(verifyCapsule(cap,keys),true); const tampered={...cap,claim:'forged'}; assert.equal(verifyCapsule(tampered,keys),false);
 assert.equal(verifyCapsule(cap,keys,new Set(['trusted'])),false);
 const mem=new CollectiveMemory({keys}); assert.throws(()=>mem.publish({...cap,integrity:{...cap.integrity,signature:'bad'}})); mem.publish(cap);
 assert.throws(()=>mem.search(context())); assert.equal(mem.search(context(),{tenant:'tenant-b',collective:'team-a'}).length,0); assert.equal(mem.search(context(),{tenant:'tenant-a',collective:'team-a'}).length,1);
 assert.equal(isApplicable(cap,{...context(),runner_fingerprint:undefined}),false);
 const expired=fixture(privateKey); // verify expiration is enforced independently of signature by using a valid signed expired capsule
 const stale=signCapsule({kind:'procedure',capsule_id:'stale',scope:{tenant:'tenant-a',collective:'team-a'},environment:expired.environment,applicability:expired.applicability,validity:{expires_at:'2000-01-01T00:00:00.000Z'},procedure:{steps:[{op:'return',value:{literal:[]}}]}},privateKey,'trusted'); assert.equal(isApplicable(stale,context()),false);
 mem.recordOutcome('capsule-1',{passed:true,agent:'agent-b'}); assert.equal(mem.outcomes('capsule-1')[0].passed,true); mem.revoke('capsule-1','contract changed'); assert.equal(mem.search(context(),{tenant:'tenant-a',collective:'team-a'}).length,0);
});
test('invalid non-JSON payload is rejected',()=>{const {privateKey}=generateKeyPairSync('ed25519');assert.throws(()=>signCapsule({kind:'procedure',x:undefined},privateKey,'k'));});

test('publication rejects malformed signed data and requires collective access',()=>{
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const keys=new Map([['trusted',publicKey]]),memory=new CollectiveMemory({keys});
 const malformed=signCapsule({kind:'procedure',capsule_id:'bad'},privateKey,'trusted');
 assert.throws(()=>memory.publish(malformed),/version/);
 const cap=fixture(privateKey);memory.publish(cap);
 assert.throws(()=>memory.search(context(),{tenant:'tenant-a'}),/collective/);
 assert.equal(memory.search(context(),{tenant:'tenant-a',collective:'other'}).length,0);
 keys.clear();assert.equal(memory.search(context(),{tenant:'tenant-a',collective:'team-a'}).length,1);
 memory.recordOutcome(cap.capsule_id,{capsule_id:'forged',passed:false});
 assert.equal(memory.outcomes(cap.capsule_id)[0].capsule_id,cap.capsule_id);
});
