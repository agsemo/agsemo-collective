import test from 'node:test';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {runAutonomousTask} from '../src/autonomous.mts';
import {parseProposal} from '../src/proposal.mts';

test('an answer memorizing author records cannot claim purchased transfer after B fails',async()=>{
 const authorRows=Array.from({length:11},(_,i)=>({id:`source-${i}`,category:i%3===0?'water':'fire',value:(i*17)%43}));
 const answer=JSON.stringify({steps:[{op:'return',value:{literal:authorRows.filter(row=>row.category==='fire')}}]});
 let purchases=0;
 const report=await runAutonomousTask({
  operationId:'overfit-provider',message:'Public inventory task',maxMicroUsdc:300000,budgetMicroUsdc:300000,parse:parseProposal,
  purchase:async request=>{purchases++;return {id:request.id,requestHash:createHash('sha256').update(request.message).digest('hex'),reserved:request.maxMicroUsdc,state:'delivered',created_at:new Date().toISOString(),http_status:200,jobId:'overfit-job',response:{status:'complete',jobId:'overfit-job',answer}};},
 });
 assert.equal(purchases,1);
 assert.equal(report.outcome,'purchased_procedure_rejected');
 assert.equal(report.failure?.phase,'transfer_gates');
 assert.equal(report.used_purchased_content,false);
 assert.equal(report.settlement,'unverified');
 assert.ok(report.transfer);
 assert.equal(report.transfer.agents[0].verification.passed,true);
 assert.equal(report.transfer.checks.transfer,false);
 assert.ok(report.local_exploration?.report);
 assert.equal(report.local_exploration.used_purchased_content,false);
 assert.equal(report.local_exploration.report.checks.transfer,true);
 assert.equal(report.answer_sha256,createHash('sha256').update(answer).digest('hex'));
});
