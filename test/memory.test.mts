import test from 'node:test';
import assert from 'node:assert/strict';
import { generateKeyPairSync, type KeyObject } from 'node:crypto';
import type { Capsule } from '../src/memory.mts';
import {signCapsule,verifyCapsule,CollectiveMemory,isApplicable,signAttestation} from '../src/memory.mts';
const checker=generateKeyPairSync('ed25519');
const checkerKeys=new Map([['checker',checker.publicKey]]);
const attest=(c:Capsule)=>signAttestation(c,{casesPassed:1,casesTotal:1,mode:'synthetic',checkerId:'checker'},checker.privateKey);
const context=()=>({domain:'inventory',contract_digest:'digest-1',contract_version:'v1',runner_fingerprint:'runner-1',capability_fingerprint:'read-only',conditions:['cursor']});
function fixture(privateKey:KeyObject):Capsule{return signCapsule({kind:'procedure',capsule_id:'capsule-1',version:1,scope:{tenant:'tenant-a',collective:'team-a'},environment:{domain:'inventory',contract_digest:'digest-1',contract_version:'v1',runner_fingerprint:'runner-1',capability_fingerprint:'read-only'},applicability:{domain:'inventory',required_conditions:['cursor'],forbidden_conditions:['write']},validity:{expires_at:'2999-01-01T00:00:00.000Z'},provenance_roots:['trace:1'],procedure:{steps:[{op:'return',value:{literal:[]}}]}},privateKey,'trusted');}
test('signature, tenant isolation, applicability, expiry and lifecycle',()=>{
 const {privateKey,publicKey}=generateKeyPairSync('ed25519'), cap=fixture(privateKey), keys=new Map([['trusted',publicKey]]);
 assert.equal(verifyCapsule(cap,keys),true); const tampered={...cap,claim:'forged'}; assert.equal(verifyCapsule(tampered,keys),false);
 assert.equal(verifyCapsule(cap,keys,new Set(['trusted'])),false);
 const mem=new CollectiveMemory({keys,checkerKeys}); assert.throws(()=>mem.publish({...cap,integrity:{...cap.integrity,signature:'bad'}} as Capsule,attest(cap))); mem.publish(cap,attest(cap));
 // @ts-expect-error Missing access must fail at runtime
 assert.throws(()=>mem.search(context())); assert.equal(mem.search(context(),{tenant:'tenant-b',collective:'team-a'}).length,0); assert.equal(mem.search(context(),{tenant:'tenant-a',collective:'team-a'}).length,1);
 // @ts-expect-error Missing fingerprint must fail applicability
 assert.equal(isApplicable(cap,{...context(),runner_fingerprint:undefined}),false);
 const expired=fixture(privateKey); // verify expiration is enforced independently of signature by using a valid signed expired capsule
 const stale=signCapsule({kind:'procedure',capsule_id:'stale',version:1,scope:{tenant:'tenant-a',collective:'team-a'},environment:expired.environment,applicability:expired.applicability,validity:{expires_at:'2000-01-01T00:00:00.000Z'},procedure:{steps:[{op:'return',value:{literal:[]}}]}},privateKey,'trusted'); assert.equal(isApplicable(stale,context()),false);
 const own={tenant:'tenant-a',collective:'team-a'}; assert.equal(mem.recordOutcome('capsule-1',{passed:true,agent:'agent-b'},own),true); assert.equal(mem.outcomes('capsule-1',own)[0].passed,true); mem.revoke('capsule-1','contract changed',own); assert.equal(mem.search(context(),{tenant:'tenant-a',collective:'team-a'}).length,0);
});
test('invalid non-JSON payload is rejected',()=>{const {privateKey}=generateKeyPairSync('ed25519');assert.throws(()=>signCapsule({kind:'procedure',x:undefined} as unknown as Omit<Capsule,'integrity'>,privateKey,'k'));});

test('publication rejects malformed signed data and requires collective access',()=>{
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const keys=new Map([['trusted',publicKey]]),memory=new CollectiveMemory({keys,checkerKeys});
 const malformed=signCapsule({kind:'procedure',capsule_id:'bad'} as unknown as Omit<Capsule,'integrity'>,privateKey,'trusted');
 assert.throws(()=>memory.publish(malformed,attest(malformed)),/version/);
 const cap=fixture(privateKey);memory.publish(cap,attest(cap));
 // @ts-expect-error Missing collective must fail at runtime
 assert.throws(()=>memory.search(context(),{tenant:'tenant-a'}),/collective/);
 assert.equal(memory.search(context(),{tenant:'tenant-a',collective:'other'}).length,0);
 keys.clear();assert.equal(memory.search(context(),{tenant:'tenant-a',collective:'team-a'}).length,1);
 assert.equal(memory.recordOutcome(cap.capsule_id,{capsule_id:'forged',passed:false},{tenant:'tenant-a',collective:'team-a'}),true);
 assert.equal(memory.outcomes(cap.capsule_id,{tenant:'tenant-a',collective:'team-a'})[0].capsule_id,cap.capsule_id);
});

test('requires independent signed evidence bound to capsule and mode',()=>{
 const author=generateKeyPairSync('ed25519'),cap=fixture(author.privateKey);
 const keys=new Map([['trusted',author.publicKey]]);
 const memory=new CollectiveMemory({keys,checkerKeys});
 // @ts-expect-error Omitted attestation must fail at runtime
 assert.throws(()=>memory.publish(cap),/attestation/);
 const a=attest(cap);
 assert.throws(()=>memory.publish(cap,{...a,cases_passed:0}),/attestation/);
 assert.throws(()=>memory.publish(cap,{...a,capsule_digest:'wrong'}),/attestation/);
 assert.throws(()=>new CollectiveMemory({keys,checkerKeys,mode:'live'}).publish(cap,a),/attestation/);
 const self=signAttestation(cap,{casesPassed:1,casesTotal:1,mode:'synthetic',checkerId:'alias'},author.privateKey);
 assert.throws(()=>new CollectiveMemory({keys,checkerKeys:new Map([['alias',author.publicKey]])}).publish(cap,self),/own capsule/);
 memory.publish(cap,a);memory.revokeKey('checker');
 assert.equal(memory.search(context(),{tenant:'tenant-a',collective:'team-a'}).length,0);
});
