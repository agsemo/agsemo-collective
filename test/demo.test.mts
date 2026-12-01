import test from 'node:test';
import assert from 'node:assert/strict';
import {runDemo} from '../src/demo.mts';
test('signed procedure transfers to changed records and rejects stale or unsafe reuse',async()=>{
 const report=await runDemo();
 assert.deepEqual(report.checks,{transfer:true,incompatible:true,malicious:true,revoked:true});
 assert.equal(report.outcomes.length,2);
 assert.equal(report.agents[0].verification.passed,true);
 assert.equal(report.agents[1].verification.passed,true);
 const records=report.agents[1].records;assert.ok(Array.isArray(records));
 assert.ok(records.every(r=>r!==null&&typeof r==='object'&&!Array.isArray(r)&&typeof r.id==='string'&&r.id.startsWith('transfer-')));
 assert.equal(report.cost.payment_state,'not_attempted');
});
