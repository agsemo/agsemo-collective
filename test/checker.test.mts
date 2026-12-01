import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync} from 'node:crypto';
import {signCapsule} from '../src/memory.mts';
import {checkInSeparateProcess} from '../src/checker.mts';
test('isolated checker withholds signatures for incorrect results',async()=>{
 const {privateKey}=generateKeyPairSync('ed25519');
 const capsule=signCapsule({kind:'procedure',capsule_id:'checker-test',version:1,scope:{tenant:'t',collective:'c'},environment:{domain:'inventory',contract_digest:'d',contract_version:'v1',runner_fingerprint:'r',capability_fingerprint:'read'},applicability:{domain:'inventory'},validity:{expires_at:'2999-01-01T00:00:00Z'},procedure:{steps:[]}},privateKey,'test-key');
 const result=await checkInSeparateProcess({capsule,result:{category:'fire',records:[]},sourceItems:[{id:'one',category:'fire'}],category:'fire'});
 assert.equal(result.verification.passed,false);assert.equal(result.attestation,undefined);
});
