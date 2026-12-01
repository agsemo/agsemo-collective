import type {MemoryStorage} from './storage.mts';
import type {InventoryRow} from './runtime.mts';
import { checkInSeparateProcess } from './checker.mts';
import { generateKeyPairSync, randomUUID } from 'node:crypto';
import { CollectiveMemory, signCapsule } from './memory.mts';
import { assertProcedure, createInventoryFixture, executeProcedure, inventoryProcedure, inventoryRegistry, verifyInventoryResult } from './runtime.mts';

const context = {domain:'inventory',contract_version:'v1',contract_digest:'inventory-cursor-snapshot-v1',runner_fingerprint:'bounded-dsl-v1',capability_fingerprint:'inventory-read-filter-v1',read_write_class:'read-only'};

const dataset = (prefix:string,count:number) => Array.from({length:count},(_,i)=>({id:`${prefix}-${i}`,category:i%3===0?'water':'fire',value:(i*17)%43}));

export async function runDemo({proposal,providerEvidence,storage,access={tenant:'demo',collective:'inventory-team'}}:{proposal?:unknown;providerEvidence?:Record<string,unknown>;storage?:MemoryStorage;access?:{tenant:string;collective:string}}={}) {
 const {privateKey,publicKey}=generateKeyPairSync('ed25519');
 const procedure=proposal??inventoryProcedure(20);
 assertProcedure(procedure);
 const events=[];
 async function execute(agent:string,rows:InventoryRow[],plan:unknown,pageSize:number) {
  const started=performance.now();
  const output=await executeProcedure({capsule:plan,input:{category:'fire'},registry:inventoryRegistry(createInventoryFixture({items:rows,pageSize}))});
  const verification=verifyInventoryResult({result:{category:'fire',records:output.result},sourceItems:rows,category:'fire'});
  return {agent,task:'Export every fire record without losses or duplicates',dataset_size:rows.length,page_size:pageSize,records:output.result,trace:output.trace,verification,duration_ms:Math.round((performance.now()-started)*100)/100};
 }
 const a=await execute('A',dataset('source',11),procedure,3);
 if(!a.verification.passed)throw Error('Author procedure failed verification');
 events.push({type:'verified',agent:'A',passed:true});
 const capsule=signCapsule({capsule_id:randomUUID(),version:1,kind:'procedure',environment:context,applicability:{domain:'inventory',read_write_class:'read-only'},scope:access,validity:{expires_at:new Date(Date.now()+3600000).toISOString()},provenance_roots:['demo-team'],procedure},privateKey,'demo-author');
 const checked=await checkInSeparateProcess({capsule,result:{category:'fire',records:a.records},sourceItems:dataset('source',11),category:'fire'});
 if(!checked.verification.passed||!checked.attestation||!checked.publicKey)throw Error('Independent checker rejected author result');
 const attestation=checked.attestation;
 const memory=new CollectiveMemory({keys:new Map([['demo-author',publicKey]]),checkerKeys:new Map([['isolated-checker',checked.publicKey]])});
 memory.publish(capsule,attestation);
 if(storage)await storage.publish(access.tenant,capsule,attestation,{keys:new Map([['demo-author',publicKey]]),checkerKeys:new Map([['isolated-checker',checked.publicKey]])});
 memory.recordOutcome(capsule.capsule_id,{agent:'A',...a.verification,evidence_mode:'synthetic'},access);
 if(storage)await storage.recordOutcome(access.tenant,capsule.capsule_id,1,{taskId:capsule.capsule_id+'-a',agentId:'A',passed:a.verification.passed,evidence:a.verification});
 events.push({type:'published',capsule_id:capsule.capsule_id});
 const selected=(storage?await storage.search(context,access,{keys:new Map([['demo-author',publicKey]]),checkerKeys:new Map([['isolated-checker',checked.publicKey]])}):memory.search(context,access))[0];
 if(!selected)throw Error('No verified applicable capsule');
 const b=await execute('B',dataset('transfer',23),selected.procedure,4);
 const bCheck=await checkInSeparateProcess({capsule:selected,result:{category:'fire',records:b.records},sourceItems:dataset('transfer',23),category:'fire'});
 b.verification=bCheck.verification;
 memory.recordOutcome(capsule.capsule_id,{agent:'B',...b.verification,evidence_mode:'synthetic'},access);
 if(storage)await storage.recordOutcome(access.tenant,capsule.capsule_id,1,{taskId:capsule.capsule_id+'-b',agentId:'B',passed:b.verification.passed,evidence:b.verification});
 const incompatible=memory.search({...context,contract_version:'v2'},access);
 let maliciousRejected=false;
 try {await executeProcedure({capsule:{steps:[{op:'call',operation_id:'shell.exec',params:{literal:{command:'echo unsafe'}},save_as:'x'}]},registry:{}});}catch {maliciousRejected=true;}
 memory.revoke(capsule.capsule_id,'Contract changed, revalidation required',access);
 if(storage)await storage.revoke(access.tenant,capsule.capsule_id,1,'Contract changed, revalidation required');
 const revokedRejected=memory.search(context,access).length===0;
 return {run_id:randomUUID(),created_at:new Date().toISOString(),mode:'synthetic',storage:storage?'postgresql':'ephemeral',origin:proposal?'External procedure executed on synthetic inventory data':'Curated procedure executed on synthetic inventory data',provider_evidence:providerEvidence??null,affiliation:'A and B are software roles operated by the same team',limitations:[...(proposal?[]:['Procedure is authored in code, not discovered by a model']),'No model baseline or measured learning benefit',...(providerEvidence?['Provider delivery is separate from settlement confirmation']:['No live Telegraph purchase in this run'])],agents:[a,b],inputs:{A:dataset('source',11),B:dataset('transfer',23)},verification_keys:{author:publicKey.export({type:'spki',format:'pem'}).toString(),checker:checked.publicKey.export({type:'spki',format:'pem'}).toString()},capsule,attestation,checks:{transfer:b.verification.passed,incompatible:incompatible.length===0,malicious:maliciousRejected,revoked:revokedRejected},outcomes:memory.outcomes(capsule.capsule_id,access),events,cost:{unit:'connector calls',total:a.trace.calls+b.trace.calls,payment_state:providerEvidence?'delivery_reported_settlement_unverified':'not_attempted'}};
}
