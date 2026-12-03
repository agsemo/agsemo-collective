import test from 'node:test';
import assert from 'node:assert/strict';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {mkdtemp,readFile,writeFile,rm,readdir,symlink,access,mkdir,stat} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {createHash} from 'node:crypto';
import type {PurchaseOperation} from '../src/purchase.mts';
import {normalizeJobResponse} from '../src/purchase.mts';
import {assertNoSecrets,buildPurchaseEvidence} from '../src/purchase-evidence.mts';
import {inventoryProcedure} from '../src/runtime.mts';

const execFileAsync=promisify(execFile);
const script=fileURLToPath(new URL('../scripts/export-purchase.mts',import.meta.url));
const noNetwork='data:text/javascript,globalThis.fetch=()=>{throw new Error("NETWORK_FORBIDDEN")};';
const sha256=(text:string)=>createHash('sha256').update(text,'utf8').digest('hex');

// Fake secret-like values, assembled at run time so no secret-like literal is stored in the repository
const fakeKey='anj'+'oman_'+'FAKE'+'KEYVALUE12345';
const fakeTgk='tg'+'k_'+'fakevalue0001';
const fakeBearer='Bear'+'er '+'fakeTokenValue123';
const fakePem='-----'+'BEGIN '+'PRIVATE KEY'+'-----';
const fakeHex64='0'+'x'+'ab'.repeat(32);
const fakeHex40='0'+'x'+'cd'.repeat(20);
const fakeEmail='fake'+'.user'+'@'+'example'+'.com';

function operation(answer:string|undefined,extra:Record<string,unknown>={}):PurchaseOperation {
 return {id:'op-1',requestHash:'a'.repeat(64),reserved:300000,state:'delivered',created_at:'2026-01-02T03:04:05.000Z',http_status:200,jobId:'job-1',
  response:{status:'complete',jobId:'job-1',...(answer===undefined?{}:{answer}),costUsd:0.00042},...extra} as unknown as PurchaseOperation;
}

test('output is built from an allowlist and never carries unknown journal or provider fields',()=>{
 const op={...operation('{}',{conversationId:'conv-fake-1',account:'acct-fake-2',apiKey:'key-fake-3'}),
  response:{status:'complete',jobId:'job-1',answer:'{}',costUsd:0.5,conversationId:'conv-fake-4',account:'acct-fake-5',apiKey:'key-fake-6',raw:{headers:'hdr-fake-7'}}} as unknown as PurchaseOperation;
 const evidence=buildPurchaseEvidence(op);
 assert.deepEqual(Object.keys(evidence).sort(),['answer','answer_sha256','cap_micro_usdc','cost_known','created_at','http_status','job_id','limitations','network_label','network_label_source','operation_id','reported_cost_usd','request_hash','response_status','schema_version','settlement','state'].sort());
 const serialized=JSON.stringify(evidence);
 for(const leaked of ['conv-fake-1','acct-fake-2','key-fake-3','conv-fake-4','acct-fake-5','key-fake-6','hdr-fake-7','conversationId','apiKey'])assert.ok(!serialized.includes(leaked),`leaked ${leaked}`);
 assert.equal(evidence.schema_version,1);assert.equal(evidence.settlement,'unverified');assert.equal(evidence.cap_micro_usdc,300000);
 assert.equal(evidence.request_hash,'a'.repeat(64));assert.equal(evidence.job_id,'job-1');assert.equal(evidence.http_status,200);assert.equal(evidence.response_status,'complete');
});

test('reported cost distinguishes null, missing, zero and positive values',()=>{
 const missingResponse=buildPurchaseEvidence({...operation(undefined),response:undefined} as PurchaseOperation);
 assert.equal(missingResponse.reported_cost_usd,null);assert.equal(missingResponse.cost_known,false);assert.equal(missingResponse.answer,null);assert.equal(missingResponse.answer_sha256,null);
 const nullCost=buildPurchaseEvidence({...operation('{}'),response:{status:'complete',answer:'{}',costUsd:null}} as unknown as PurchaseOperation);
 assert.equal(nullCost.reported_cost_usd,null);assert.equal(nullCost.cost_known,false);
 const missingCost=buildPurchaseEvidence({...operation('{}'),response:{status:'complete',answer:'{}'}} as unknown as PurchaseOperation);
 assert.equal(missingCost.reported_cost_usd,null);assert.equal(missingCost.cost_known,false);
 const zero=buildPurchaseEvidence({...operation('{}'),response:{status:'complete',answer:'{}',costUsd:0}} as unknown as PurchaseOperation);
 assert.equal(zero.reported_cost_usd,0);assert.equal(zero.cost_known,true);
 const positive=buildPurchaseEvidence(operation('{}'));
 assert.equal(positive.reported_cost_usd,0.00042);assert.equal(positive.cost_known,true);
});

test('malformed answer is kept byte for byte with its SHA-256 hash',()=>{
 for(const answer of ['{"steps":[{"op":"call"}','  é\r\n\t{"x":1}\n\n','']) {
  const evidence=buildPurchaseEvidence(operation(answer));
  assert.equal(evidence.answer,answer);
  assert.equal(evidence.answer_sha256,sha256(answer));
  assert.equal(evidence.answer_sha256,createHash('sha256').update(Buffer.from(answer,'utf8')).digest('hex'));
 }
});

test('every secret category is refused and the error names only the category',()=>{
 const cases:Array<[string,string,string]>=[
  ['telegraph_api_key',fakeKey,'api key prefix'],
  ['telegraph_api_key',fakeTgk,'tgk prefix'],
  ['bearer_token',fakeBearer,'bearer token'],
  ['private_key',fakePem,'PEM private key header'],
  ['hex_64_secret',fakeHex64,'0x plus 64 hex'],
  ['email_address',fakeEmail,'email address'],
  ['wallet_address',fakeHex40,'0x plus 40 hex'],
 ];
 for(const [category,value,label] of cases) {
  let caught:unknown;
  try {assertNoSecrets(`prefix ${value} suffix`);}catch(error){caught=error;}
  assert.ok(caught instanceof Error,label);
  assert.equal(caught.message,`Refusing to export: value matches secret category ${category}`,label);
  assert.ok(!caught.message.includes(value),`${label} value must not be echoed`);
  assert.throws(()=>buildPurchaseEvidence(operation(`answer ${value}`)),(error:unknown)=>{
   assert.ok(error instanceof Error);assert.ok(error.message.includes(category));assert.ok(!error.message.includes(value));return true;
  },label);
 }
});

test('secret detection also runs on the complete serialized output, not only the answer',()=>{
 assert.doesNotThrow(()=>buildPurchaseEvidence(operation('{}'),{networkLabel:'Base Sepolia'}));
 const leakingJob={...operation('{}'),jobId:fakeHex64} as PurchaseOperation;
 assert.throws(()=>buildPurchaseEvidence(leakingJob),(error:unknown)=>{
  assert.ok(error instanceof Error);
  assert.equal(error.message,'Refusing to export: value matches secret category hex_64_secret');
  assert.ok(!error.message.includes(fakeHex64));return true;
 });
});

test('ordinary procedure JSON and SHA-256 hashes are allowed',()=>{
 const procedure=JSON.stringify(inventoryProcedure(20));
 assert.doesNotThrow(()=>assertNoSecrets(procedure));
 assert.doesNotThrow(()=>assertNoSecrets(sha256('procedure')));
 assert.doesNotThrow(()=>assertNoSecrets('a'.repeat(64)));
 const evidence=buildPurchaseEvidence(operation(procedure));
 assert.equal(evidence.answer,procedure);assert.equal(evidence.request_hash,'a'.repeat(64));
});

test('exports versioned provider attribution as a bounded supplement while keeping claims separate',()=>{
 const observedAt='2026-12-03T20:50:00.000Z';
 const receiptHash='0x'+'ab'.repeat(32),wallet='0x'+'cd'.repeat(20);
 const raw=JSON.stringify({status:'complete',jobId:'job-1',conversationId:'conv-1',messageId:'msg-1',answer:'{}',costUsd:0.00042,
  sources:[{id:'src-1',providerId:'provider-1',receipt_hash:receiptHash,receiptHash:'receipt-1',walletAddress:wallet,url:'https://private.example'}],account:'acct-secret',apiKey:'key-secret'});
 const response=normalizeJobResponse(JSON.parse(raw),{endpoint:'POST /agent/chat',observedAt,rawResponse:raw});
 const evidence=buildPurchaseEvidence({...operation('{}'),response} as PurchaseOperation);
 assert.deepEqual(evidence.provider_attribution,{
  schema_version:1,endpoint:'POST /agent/chat',observed_at:observedAt,raw_response_sha256:sha256(raw),serialization_sha256:null,
  conversation_id:'conv-1',message_id:'msg-1',source_ids:['src-1'],reported_provider_ids:['provider-1'],reported_receipt_ids:['receipt-1','0x'+'ab'.repeat(32)],
 });
 assert.equal(evidence.reported_cost_usd,0.00042);assert.equal(evidence.settlement,'unverified');
 const serialized=JSON.stringify(evidence);
 for(const omitted of ['private.example','acct-secret','apiKey','key-secret',wallet])assert.ok(!serialized.includes(omitted));
 assert.ok(evidence.limitations.some(item=>item.includes('do not prove provider identity or settlement')));
});

test('network label is never inferred and invalid labels are refused',()=>{
 const none=buildPurchaseEvidence(operation('{}'));
 assert.equal(none.network_label,null);assert.equal(none.network_label_source,null);
 const labelled=buildPurchaseEvidence(operation('{}'),{networkLabel:'Base Sepolia_v1.2-test'});
 assert.equal(labelled.network_label,'Base Sepolia_v1.2-test');assert.equal(labelled.network_label_source,'operator_supplied');
 assert.equal(buildPurchaseEvidence(operation('{}'),{networkLabel:'x'.repeat(64)}).network_label,'x'.repeat(64));
 for(const label of ['','x'.repeat(65),'bad@label','a/b','tab\there','new\nline'])
  assert.throws(()=>buildPurchaseEvidence(operation('{}'),{networkLabel:label}),/network label/i);
 // Labels within the character set that look like secrets are refused by the output secret check
 assert.throws(()=>buildPurchaseEvidence(operation('{}'),{networkLabel:fakeHex40}),/category wallet_address/);
 assert.throws(()=>buildPurchaseEvidence(operation('{}'),{networkLabel:fakeEmail}),/network label/i);
});

async function writeJournal(directory:string,answer:string):Promise<string> {
 const journal=JSON.stringify({'op-1':{id:'op-1',requestHash:'a'.repeat(64),reserved:300000,state:'delivered',created_at:'2026-01-02T03:04:05.000Z',http_status:200,jobId:'job-1',
  conversationId:'conv-fake-1',account:'acct-fake-2',
  response:{status:'complete',jobId:'job-1',answer,costUsd:0.00042,apiKey:'key-fake-3'}}},null,2);
 await writeFile(join(directory,'operations.json'),journal);
 return journal;
}

async function runCli(args:string[],env:Record<string,string>={}) {
 try {
  const {stdout,stderr}=await execFileAsync(process.execPath,['--import',noNetwork,script,...args],{env:{...process.env,TELEGRAPH_API_KEY:'',...env},timeout:15000});
  return {code:0,stdout,stderr};
 }catch(error){
  const failure=error as {code:number;stdout:string;stderr:string};
  return {code:failure.code,stdout:failure.stdout,stderr:failure.stderr};
 }
}

test('CLI success leaves the journal bytes unchanged, writes 0600 output and makes no network call',async()=>{
 const root=await mkdtemp(join(tmpdir(),'collective-export-'));
 try {
  const journalDir=join(root,'journal');await mkdir(journalDir);
  const journal=await writeJournal(journalDir,'{"steps":[{"op":"call"}');
  const output=join(root,'evidence.json');
  const result=await runCli(['op-1',journalDir,output,'Base Sepolia'],{TELEGRAPH_API_KEY:fakeKey});
  assert.equal(result.code,0,result.stderr);
  const printed=JSON.parse(result.stdout.trim());
  assert.deepEqual(Object.keys(printed).sort(),['answer_sha256','operation_id','output']);
  assert.equal(printed.operation_id,'op-1');assert.equal(printed.answer_sha256,sha256('{"steps":[{"op":"call"}'));assert.equal(printed.output,output);
  assert.ok(!result.stdout.includes(fakeKey)&&!result.stderr.includes(fakeKey));
  const written=await readFile(output,'utf8');
  assert.ok(!written.includes(fakeKey));
  const evidence=JSON.parse(written);
  assert.equal(evidence.answer,'{"steps":[{"op":"call"}');assert.equal(evidence.network_label,'Base Sepolia');assert.equal(evidence.network_label_source,'operator_supplied');
  assert.equal(evidence.reported_cost_usd,0.00042);
  for(const leaked of ['conv-fake-1','acct-fake-2','key-fake-3'])assert.ok(!written.includes(leaked));
  if(process.platform!=='win32')assert.equal((await stat(output)).mode&0o777,0o600);
  assert.equal(await readFile(join(journalDir,'operations.json'),'utf8'),journal,'journal bytes unchanged');
  assert.deepEqual((await readdir(journalDir)).sort(),['operations.json'],'no lock or other file created in the journal');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('CLI exports an allowlisted 32-byte receipt hash without relaxing other secret checks',async()=>{
 const root=await mkdtemp(join(tmpdir(),'collective-export-receipt-'));
 const receiptHash='0x'+'ef'.repeat(32),wallet='0x'+'ab'.repeat(20);
 try {
  const journalDir=join(root,'journal');await mkdir(journalDir);
  const value=JSON.parse(await writeJournal(journalDir,'{}')) as Record<string,any>;
  value['op-1'].response.attribution={schema_version:1,endpoint:'GET /agent/jobs/{jobId}',observed_at:'2026-12-03T20:50:00.000Z',
   raw_response_sha256:null,serialization_sha256:'a'.repeat(64),conversation_id:null,message_id:null,source_ids:null,reported_provider_ids:null,reported_receipt_ids:[receiptHash]};
  value['op-1'].response.walletAddress=wallet;
  await writeFile(join(journalDir,'operations.json'),JSON.stringify(value));
  const output=join(root,'receipt-evidence.json');
  const result=await runCli(['op-1',journalDir,output]);
  assert.equal(result.code,0,result.stderr);
  const written=await readFile(output,'utf8'),evidence=JSON.parse(written);
  assert.deepEqual(evidence.provider_attribution.reported_receipt_ids,[receiptHash]);
  assert.ok(!written.includes(wallet));
 }finally{await rm(root,{recursive:true,force:true});}
});

test('CLI refuses to overwrite an existing output file',async()=>{
 const root=await mkdtemp(join(tmpdir(),'collective-export-'));
 try {
  const journalDir=join(root,'journal');await mkdir(journalDir);
  await writeJournal(journalDir,'{}');
  const output=join(root,'evidence.json');
  assert.equal((await runCli(['op-1',journalDir,output])).code,0);
  const before=await readFile(output,'utf8');
  const second=await runCli(['op-1',journalDir,output]);
  assert.equal(second.code,1);assert.match(second.stderr,/EEXIST/);
  assert.equal(await readFile(output,'utf8'),before,'existing output is not overwritten');
 }finally{await rm(root,{recursive:true,force:true});}
});

test('CLI refuses to write inside the journal directory, including through a symlinked parent',async()=>{
 const root=await mkdtemp(join(tmpdir(),'collective-export-'));
 try {
  const journalDir=join(root,'journal');await mkdir(journalDir);
  const journal=await writeJournal(journalDir,'{}');
  const direct=await runCli(['op-1',journalDir,join(journalDir,'copy.json')]);
  assert.equal(direct.code,1);assert.match(direct.stderr,/inside the journal directory/);
  await assert.rejects(access(join(journalDir,'copy.json')));
  const link=join(root,'link');await symlink(journalDir,link,'junction'); // junctions need no extra rights on Windows
  const viaLink=await runCli(['op-1',journalDir,join(link,'copy.json')]);
  assert.equal(viaLink.code,1);assert.match(viaLink.stderr,/inside the journal directory/);
  await assert.rejects(access(join(journalDir,'copy.json')));
  const viaJournalLink=await runCli(['op-1',link,join(root,'out.json')]);
  assert.equal(viaJournalLink.code,0,'a link outside the journal is not inside the journal directory');
  assert.equal(await readFile(join(journalDir,'operations.json'),'utf8'),journal);
  assert.deepEqual((await readdir(journalDir)).sort(),['operations.json']);
 }finally{await rm(root,{recursive:true,force:true});}
});

test('CLI reports errors briefly and exits 1 without secret values',async()=>{
 const root=await mkdtemp(join(tmpdir(),'collective-export-'));
 try {
  const journalDir=join(root,'journal');await mkdir(journalDir);
  await writeJournal(journalDir,'{}');
  const unknown=await runCli(['missing-op',journalDir,join(root,'a.json')]);
  assert.equal(unknown.code,1);assert.match(unknown.stderr,/Unknown operation/);
  const usage=await runCli(['op-1']);
  assert.equal(usage.code,1);assert.match(usage.stderr,/Usage/);
  const badLabel=await runCli(['op-1',journalDir,join(root,'b.json'),'bad@label'],{TELEGRAPH_API_KEY:fakeKey});
  assert.equal(badLabel.code,1);assert.ok(!badLabel.stderr.includes(fakeKey));
  await assert.rejects(access(join(root,'b.json')));
  await writeJournal(journalDir,fakeKey);
  const secretAnswer=await runCli(['op-1',journalDir,join(root,'secret.json')]);
  assert.equal(secretAnswer.code,1);assert.match(secretAnswer.stderr,/secret category telegraph_api_key/);
  assert.ok(!secretAnswer.stderr.includes(fakeKey));await assert.rejects(access(join(root,'secret.json')));
 }finally{await rm(root,{recursive:true,force:true});}
});
