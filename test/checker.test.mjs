import test from 'node:test';
import assert from 'node:assert/strict';
import {checkInSeparateProcess} from '../src/checker.mjs';
test('isolated checker withholds signatures for incorrect results',async()=>{
 const result=await checkInSeparateProcess({capsule:{kind:'procedure'},result:{category:'fire',records:[]},sourceItems:[{id:'one',category:'fire'}],category:'fire'});
 assert.equal(result.verification.passed,false);assert.equal(result.attestation,undefined);
});
