import {readFile,mkdir,writeFile} from 'node:fs/promises';
import {join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import {parseProposal} from '../src/proposal.mts';
import {executeProcedure,verifyInventoryResult} from '../src/runtime.mts';
import {createInventoryService,registryFor} from '../src/inventory-api.mts';
import {runDemo} from '../src/demo.mts';

const [source,destination,...extra]=process.argv.slice(2);
if(!source||!destination||extra.length)throw Error('Usage: node scripts/evaluate-proposal.mts PROPOSAL.json OUTPUT_DIR');
const raw=await readFile(source,'utf8'),output=resolve(destination);
await mkdir(output,{recursive:false});
// Freeze the supplied bytes before any execution, no repair or reference substitution
await writeFile(join(output,'proposal.json'),raw,{flag:'wx'});
const metadata={kind:'supplied-procedure-evaluation',proposal_sha256:createHash('sha256').update(raw).digest('hex'),generator:'not established by this evaluator',generation_cost:'unknown',payment:'not_attempted',runtime:process.version};
await writeFile(join(output,'manifest.json'),JSON.stringify(metadata,null,2),{flag:'wx'});
try {
 const proposal=parseProposal(raw);
 const authorRows=Array.from({length:11},(_,i)=>({id:`author-${i}`,category:i%3===0?'water':'fire',value:(i*17)%43}));
 const result=await executeProcedure({capsule:proposal,input:{category:'fire'},registry:registryFor(createInventoryService({version:'v1',items:authorRows,pageSize:3}))});
 const verification=verifyInventoryResult({result:{category:'fire',records:result.result},sourceItems:authorRows,category:'fire'});
 await writeFile(join(output,'author.json'),JSON.stringify({verification,trace:result.trace},null,2),{flag:'wx'});
 if(!verification.passed)throw Error('Author verification failed');
 const report=await runDemo({proposal});
 await writeFile(join(output,'transfer.json'),JSON.stringify(report,null,2),{flag:'wx'});
 if(Object.values(report.checks).some(passed=>passed!==true))throw Error('Frozen transfer or rejection gate failed');
 console.log(JSON.stringify({author_passed:true,checks:report.checks,proposal_sha256:metadata.proposal_sha256}));
}catch(error){
 await writeFile(join(output,'failure.json'),JSON.stringify({error:error instanceof Error?error.message:'Unknown evaluation failure'},null,2),{flag:'wx'});
 throw error;
}
