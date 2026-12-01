import test from 'node:test';
import assert from 'node:assert/strict';
import {runDemo} from '../src/demo.mts';
test('signed procedure transfers to changed records and rejects stale or unsafe reuse',async()=>{
 const report=await runDemo();
 assert.deepEqual(report.checks,{transfer:true,incompatible:true,malicious:true,revoked:true});
 assert.equal(report.outcomes.length,2);
 assert.equal(report.agents[0].verification.passed,true);
 assert.equal(report.agents[1].verification.passed,true);
 assert.ok(report.agents[1].records.every(r=>r.id.startsWith('transfer-')));
 assert.equal(report.cost.payment_state,'not_attempted');
});
