import test from 'node:test';
import assert from 'node:assert/strict';
import {runDemo} from '../src/demo.mts';
import {verifyEvidence} from '../src/evidence.mts';
test('exported evidence can be checked offline and rejects altered signatures or results',async()=>{
 const report=JSON.parse(JSON.stringify(await runDemo()));
 assert.deepEqual(verifyEvidence(report),{valid:true,identityTrust:'embedded-only',reason:null});
 const badResult=structuredClone(report);badResult.agents[1].records[0].value=-1;
 assert.equal(verifyEvidence(badResult).valid,false);
 const badCapsule=structuredClone(report);badCapsule.capsule.version=99;
 assert.equal(verifyEvidence(badCapsule).valid,false);
 const badAttestation=structuredClone(report);badAttestation.attestation.signature='forged';
 assert.equal(verifyEvidence(badAttestation).valid,false);
});
