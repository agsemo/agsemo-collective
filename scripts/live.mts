import {resolve,join} from 'node:path';
import {writeFile} from 'node:fs/promises';
import {PurchaseJournal} from '../src/purchase.mts';
import {publicAcquisitionMessage,parseProposal} from '../src/proposal.mts';
import {runDemo} from '../src/demo.mts';

const [action,id,directoryArg,totalArg,requestArg]=process.argv.slice(2);
if(!['request','reconcile'].includes(action)||!id||!directoryArg||!totalArg)throw Error('Usage: node scripts/live.mts request|reconcile ID JOURNAL_DIR TOTAL_MICRO_USDC [REQUEST_MICRO_USDC]');
const directory=resolve(directoryArg);
const journal=new PurchaseJournal({directory,totalMicroUsdc:Number(totalArg),apiKey:process.env.TELEGRAPH_API_KEY});
const message=publicAcquisitionMessage();
const operation=action==='request'?await journal.perform({id,message,maxMicroUsdc:Number(requestArg)}):await journal.reconcile(id);
console.log(JSON.stringify({id:operation.id,state:operation.state,jobId:operation.jobId??null,http_status:operation.http_status??null}));
if(operation.state==='delivered'&&operation.response?.status==='complete') {
 const proposal=parseProposal(operation.response.answer);
 const report=await runDemo({proposal,providerEvidence:{operation_id:id,job_id:operation.jobId,request_hash:operation.requestHash,reported_cost_usd:operation.response.costUsd??null,source:'Telegraph API',settlement:'unverified'}});
 await writeFile(join(directory,id+'-transfer.json'),JSON.stringify(report,null,2),{mode:0o600});
 if(Object.values(report.checks).some(passed=>passed!==true))throw Error('Delivered proposal failed verification, the purchase must not be repeated');
 await writeFile(join(directory,id+'-verified.json'),JSON.stringify(report,null,2),{mode:0o600});
 console.log(JSON.stringify({verified:report.checks,report_file:join(directory,id+'-verified.json')}));
}
