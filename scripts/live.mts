import {resolve,join} from 'node:path';
import {mkdir,writeFile} from 'node:fs/promises';
import {PostgresPurchaseJournal} from '../src/purchase-postgres.mts';
import {createConfiguredPurchaseJournal} from '../src/purchase-factory.mts';
import type {PurchaseOperation} from '../src/purchase.mts';
import {publicAcquisitionMessage,parseProposal} from '../src/proposal.mts';
import {runDemo} from '../src/demo.mts';
import {createHash} from 'node:crypto';

const [action,id,directoryArg,totalArg,requestArg]=process.argv.slice(2);
if(!['request','reconcile','evaluate'].includes(action)||!id||!directoryArg||!totalArg)throw Error('Usage: node scripts/live.mts request|reconcile|evaluate ID JOURNAL_DIR TOTAL_MICRO_USDC [REQUEST_MICRO_USDC]');
if(['__proto__','constructor','prototype'].includes(id)||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw Error('Invalid operation id');
const directory=resolve(directoryArg);
await mkdir(directory,{recursive:true,mode:0o700});
const apiKey=process.env.TELEGRAPH_API_KEY;
const journal=createConfiguredPurchaseJournal({directory,totalMicroUsdc:Number(totalArg),apiKey});
const message=publicAcquisitionMessage();
let operation:PurchaseOperation;
try{operation=action==='request'?await journal.perform({id,message,maxMicroUsdc:Number(requestArg)}):action==='reconcile'?await journal.reconcile(id):await journal.inspect(id);}
finally{if(journal instanceof PostgresPurchaseJournal)await journal.close();}
console.log(JSON.stringify({id:operation.id,state:operation.state,jobId:operation.jobId??null,http_status:operation.http_status??null}));
if(operation.state==='delivered'&&operation.response?.status==='complete') {
 const providerEvidence={operation_id:id,job_id:operation.jobId??null,request_hash:operation.requestHash,reported_cost_usd:operation.response.costUsd??null,source:'Telegraph API',settlement:'unverified'};
 let phase='parse_and_validate';
 let report:Awaited<ReturnType<typeof runDemo>>|undefined;
 let failure:{phase:string;error_type:string;reason:string}|undefined;
 try{
  const proposal=parseProposal(operation.response.answer);
  phase='execution_and_verification';
  report=await runDemo({proposal,providerEvidence:providerEvidence});
  phase='transfer_gates';
  if(Object.values(report.checks).some(passed=>passed!==true))throw Error('Transfer gates failed');
 }catch(error){failure={phase,error_type:error instanceof Error?error.name:'Error',reason:phase==='parse_and_validate'?'Delivered answer is not valid bounded procedure JSON':phase==='transfer_gates'?'Delivered procedure failed transfer gates':'Delivered procedure failed execution or verification'};}
 if(report)await writeFile(join(directory,id+'-transfer.json'),JSON.stringify(report,null,2),{mode:0o600,flag:'wx'});
 if(failure){
  const file=join(directory,id+'-rejected.json');
  await writeFile(file,JSON.stringify({schema_version:1,status:'rejected',created_at:new Date().toISOString(),provider_evidence:providerEvidence,answer_sha256:typeof operation.response.answer==='string'?createHash('sha256').update(operation.response.answer).digest('hex'):null,...failure,connector_calls:failure.phase==='parse_and_validate'?0:null,purchase_repeated:false},null,2),{mode:0o600,flag:'wx'});
  console.log(JSON.stringify({status:'rejected',phase:failure.phase,report_file:file}));process.exitCode=1;
 }else{
  await writeFile(join(directory,id+'-verified.json'),JSON.stringify(report,null,2),{mode:0o600,flag:'wx'});
  console.log(JSON.stringify({verified:report!.checks,report_file:join(directory,id+'-verified.json')}));
 }
}else if(action==='evaluate'){
 throw Error('Offline evaluation requires a delivered complete response');
}
