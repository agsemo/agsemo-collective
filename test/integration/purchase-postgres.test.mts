import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {execFileSync,spawnSync} from 'node:child_process';
import {mkdtemp,readFile as readTempFile,rm} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {Pool} from 'pg';
import {PostgresPurchaseJournal} from '../../src/purchase-postgres.mts';
import {createConfiguredPurchaseJournal} from '../../src/purchase-factory.mts';
import {purchaseAndReconcile} from '../../src/autonomous.mts';
import type {JsonFetch} from '../../src/wire.mts';

const url=process.env.COLLECTIVE_TEST_DATABASE_URL;
test('Postgres purchase call path fences duplicate POSTs and holds shared budget', {skip:!url}, async()=>{
 const admin=new Pool({connectionString:url});const account='issue42-'+Date.now();
 await admin.query(await readFile(new URL('../../migrations/009_purchase_ledger.sql',import.meta.url),'utf8'));
 let posts=0,accountingReads=0;
 const fake:JsonFetch=async(_url,init)=>{
  if(init?.method==='POST'){posts++;return {ok:true,status:200,json:async()=>({status:'complete',jobId:'job-42',answer:'ignored',costUsd:0.01})};}
  accountingReads++;return {ok:true,status:200,json:async()=>({status:'complete',jobId:'job-42',costUsd:0.15})};
 };
 const journal=createConfiguredPurchaseJournal({directory:'/tmp/issue42-unused-file-mode',totalMicroUsdc:300_000,apiKey:'fake-test-key',environment:{PURCHASE_DATABASE_URL:url,PURCHASE_ACCOUNT_ID:account},fetchImpl:fake});
 assert.ok(journal instanceof PostgresPurchaseJournal);
 try{
  const first=await purchaseAndReconcile(journal,{id:'dup',message:'public test',maxMicroUsdc:200_000},{polls:0});
  assert.equal(first.state,'delivered');assert.equal(posts,1);
  await journal.perform({id:'dup',message:'public test',maxMicroUsdc:200_000});assert.equal(posts,1);
  await assert.rejects(journal.perform({id:'dup',message:'changed',maxMicroUsdc:200_000}),/Idempotency conflict/);assert.equal(posts,1);
  const supplement=await journal.refreshAccounting('dup');assert.equal(supplement.reported_cost_usd,0.15);assert.equal(supplement.cost_above_reserved_cap,false);assert.equal(supplement.cost_disagreement,true);assert.equal(supplement.incident,'reported_cost_disagrees_with_prior_observation');assert.equal(supplement.settlement,'unverified');
  const preserved=await admin.query("SELECT reported_cost_micro_usdc FROM purchase_accounting_observations WHERE account_id=$1 AND operation_id=$2 ORDER BY CASE WHEN payload->>'source'='provider_post_response' THEN 0 ELSE 1 END,observed_at",[account,'dup']);assert.deepEqual(preserved.rows.map(r=>Number(r.reported_cost_micro_usdc)),[10_000,150_000]);
  await assert.rejects(admin.query("UPDATE purchase_accounting_observations SET reported_cost_micro_usdc=0 WHERE account_id=$1",[account]),/append-only/);
  await assert.rejects(admin.query('DELETE FROM purchase_accounting_observations WHERE account_id=$1',[account]),/append-only/);
  await assert.rejects(journal.perform({id:'new',message:'another',maxMicroUsdc:1}),/on hold/);assert.equal(posts,1);
 }finally{await journal.close();await admin.query('TRUNCATE purchase_accounting_observations,purchase_operations,purchase_accounts CASCADE');await admin.end();}
});

test('ambiguous POST remains reserved and replay never resends', {skip:!url}, async()=>{
 const account='issue42-unknown-'+Date.now(),admin=new Pool({connectionString:url});let posts=0;
 const fake:JsonFetch=async(_url,init)=>{if(init?.method==='POST'){posts++;throw Error('lost response');}throw Error('unexpected GET');};
 const journal=new PostgresPurchaseJournal({databaseUrl:url!,accountId:account,totalMicroUsdc:50,apiKey:'fake-test-key',fetchImpl:fake});
 try{
  const result=await purchaseAndReconcile(journal,{id:'lost',message:'public test',maxMicroUsdc:50},{polls:0});assert.equal(result.state,'unknown');assert.equal(posts,1);
  const replay=await journal.perform({id:'lost',message:'public test',maxMicroUsdc:50});assert.equal(replay.state,'unknown');assert.equal(posts,1);
  await assert.rejects(journal.perform({id:'another',message:'public test',maxMicroUsdc:1}),/Total budget exceeded/);assert.equal(posts,1);
 }finally{await journal.close();await admin.query('DELETE FROM purchase_operations WHERE account_id=$1',[account]);await admin.query('DELETE FROM purchase_accounts WHERE account_id=$1',[account]);await admin.end();}
});

test('a committed dispatch fence survives a crash before network send', {skip:!url}, async()=>{
 const account='issue42-fence-'+Date.now(),admin=new Pool({connectionString:url}),token='aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';let posts=0;
 const message='public test',requestHash=(await import('node:crypto')).createHash('sha256').update(message).digest('hex');
 await admin.query(await readFile(new URL('../../migrations/009_purchase_ledger.sql',import.meta.url),'utf8'));
 await admin.query('INSERT INTO purchase_accounts(account_id,budget_limit_micro_usdc) VALUES($1,20)',[account]);
 await admin.query("INSERT INTO purchase_operations(account_id,operation_id,request_hash,reserved_micro_usdc,state,dispatch_token) VALUES($1,'fenced',$2,20,'unknown',$3)",[account,requestHash,token]);
 const journal=new PostgresPurchaseJournal({databaseUrl:url!,accountId:account,totalMicroUsdc:20,apiKey:'fake-test-key',fetchImpl:async()=>{posts++;throw Error('must not dispatch');}});
 try{const result=await journal.perform({id:'fenced',message,maxMicroUsdc:20});assert.equal(result.state,'unknown');assert.equal(posts,0);}
 finally{await journal.close();await admin.query('DELETE FROM purchase_operations WHERE account_id=$1',[account]);await admin.query('DELETE FROM purchase_accounts WHERE account_id=$1',[account]);await admin.end();}
});

test('reconciliation records cost changes from the original POST and holds the account', {skip:!url}, async()=>{
 const account='issue42-reconcile-'+Date.now(),admin=new Pool({connectionString:url});let posts=0,gets=0;
 const fake:JsonFetch=async(_url,init)=>{
  if(init?.method==='POST'){posts++;return {ok:true,status:200,json:async()=>({status:'running',jobId:'reconcile-job',costUsd:0.01})};}
  gets++;return {ok:true,status:200,json:async()=>({status:'complete',jobId:'reconcile-job',costUsd:0.15})};
 };
 const journal=new PostgresPurchaseJournal({databaseUrl:url!,accountId:account,totalMicroUsdc:300_000,apiKey:'fake-test-key',fetchImpl:fake});
 try{
  const result=await purchaseAndReconcile(journal,{id:'reconcile',message:'public test',maxMicroUsdc:200_000},{polls:1,delayMs:0});
  assert.equal(result.state,'delivered');assert.equal(posts,1);assert.equal(gets,1);
  const rows=await admin.query('SELECT reported_cost_micro_usdc,cost_disagreement FROM purchase_accounting_observations WHERE account_id=$1 AND operation_id=$2',[account,'reconcile']);
  assert.deepEqual(rows.rows.map(r=>Number(r.reported_cost_micro_usdc)),[10_000,150_000]);assert.equal(rows.rows[1].cost_disagreement,true);
  const held=await admin.query('SELECT state FROM purchase_accounts WHERE account_id=$1',[account]);assert.equal(held.rows[0].state,'incident_hold');
 }finally{await journal.close();await admin.query('TRUNCATE purchase_accounting_observations,purchase_operations,purchase_accounts CASCADE');await admin.end();}
});

test('a late stale reconcile response cannot downgrade delivered state', {skip:!url}, async()=>{
 const account='issue42-stale-'+Date.now(),admin=new Pool({connectionString:url});let gets=0;
 const fake:JsonFetch=async(_url,init)=>{
  if(init?.method==='POST')return {ok:true,status:200,json:async()=>({status:'running',jobId:'stale-job',costUsd:0.01})};
  const index=++gets;if(index===1)await new Promise(r=>setTimeout(r,30));
  return {ok:true,status:200,json:async()=>({status:index===1?'running':'complete',jobId:'stale-job',costUsd:0.01})};
 };
 const a=new PostgresPurchaseJournal({databaseUrl:url!,accountId:account,totalMicroUsdc:100_000,apiKey:'fake-test-key',fetchImpl:fake});
 const b=new PostgresPurchaseJournal({databaseUrl:url!,accountId:account,totalMicroUsdc:100_000,apiKey:'fake-test-key',fetchImpl:fake});
 try{
  await a.perform({id:'stale',message:'request',maxMicroUsdc:50_000});
  await Promise.all([a.reconcile('stale'),b.reconcile('stale')]);
  const row=await admin.query('SELECT state,response FROM purchase_operations WHERE account_id=$1 AND operation_id=$2',[account,'stale']);
  assert.equal(row.rows[0].state,'delivered');assert.equal(row.rows[0].response.status,'complete');
 }finally{await a.close();await b.close();await admin.query('TRUNCATE purchase_accounting_observations,purchase_operations,purchase_accounts CASCADE');await admin.end();}
});

test('live evaluate and purchase export read PostgreSQL without API credentials or network calls', {skip:!url}, async()=>{
 const account='issue42-cli-'+Date.now(),admin=new Pool({connectionString:url}),root=await mkdtemp(join(tmpdir(),'issue42-live-'));
 const liveDir=join(root,'new-live-output'),exportFile=join(root,'purchase.json'),hash='a'.repeat(64),token='bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
 await admin.query(await readFile(new URL('../../migrations/009_purchase_ledger.sql',import.meta.url),'utf8'));
 await admin.query('INSERT INTO purchase_accounts(account_id,budget_limit_micro_usdc) VALUES($1,300000)',[account]);
 await admin.query(`INSERT INTO purchase_operations(account_id,operation_id,request_hash,reserved_micro_usdc,state,job_id,http_status,response,reported_cost_micro_usdc,dispatch_token)
  VALUES($1,'cli-op',$2,200000,'delivered','cli-job',200,$3,10000,$4)`,[account,hash,{status:'complete',jobId:'cli-job',answer:'not-json',costUsd:0.01},token]);
 const env={...process.env,PURCHASE_DATABASE_URL:url,PURCHASE_ACCOUNT_ID:account,PURCHASE_BUDGET_MICRO_USDC:'300000',TELEGRAPH_API_KEY:''};
 const noNetwork=['--import','data:text/javascript,globalThis.fetch=()=>{throw new Error("NETWORK_FORBIDDEN")};'];
 try{
  const evaluated=spawnSync(process.execPath,[...noNetwork,'scripts/live.mts','evaluate','cli-op',liveDir,'300000'],{cwd:process.cwd(),env,encoding:'utf8'});
  assert.equal(evaluated.status,1);assert.match(evaluated.stdout,/"status":"rejected"/);assert.doesNotMatch(evaluated.stderr,/NETWORK_FORBIDDEN/);
  assert.ok((await readTempFile(join(liveDir,'cli-op-rejected.json'),'utf8')).includes('rejected'));
  execFileSync(process.execPath,[...noNetwork,'scripts/export-purchase.mts','cli-op',liveDir,exportFile],{cwd:process.cwd(),env,encoding:'utf8'});
  assert.ok((await readTempFile(exportFile,'utf8')).includes('cli-op'));
 }finally{await admin.query('TRUNCATE purchase_accounting_observations,purchase_operations,purchase_accounts CASCADE');await admin.end();await rm(root,{recursive:true,force:true});}
});

test('concurrent operations share one account budget and duplicate IDs dispatch once', {skip:!url}, async()=>{
 const account='issue42-race-'+Date.now(),admin=new Pool({connectionString:url});let posts=0;
 const fake:JsonFetch=async(_url,init)=>{if(init?.method==='POST')posts++;await new Promise(r=>setTimeout(r,20));return {ok:true,status:200,json:async()=>({status:'running',jobId:'race-job'})};};
 const a=new PostgresPurchaseJournal({databaseUrl:url!,accountId:account,totalMicroUsdc:100,apiKey:'fake-test-key',fetchImpl:fake});
 const b=new PostgresPurchaseJournal({databaseUrl:url!,accountId:account,totalMicroUsdc:100,apiKey:'fake-test-key',fetchImpl:fake});
 try{
  const [x,y]=await Promise.all([a.perform({id:'same',message:'same request',maxMicroUsdc:40}),b.perform({id:'same',message:'same request',maxMicroUsdc:40})]);
  assert.equal(posts,1);assert.equal(x.id,y.id);
  const outcomes=await Promise.allSettled([a.perform({id:'left',message:'left',maxMicroUsdc:40}),b.perform({id:'right',message:'right',maxMicroUsdc:40})]);
  assert.equal(outcomes.filter(o=>o.status==='fulfilled').length,1);assert.equal(outcomes.filter(o=>o.status==='rejected').length,1);assert.equal(posts,2);
 }finally{await a.close();await b.close();await admin.query('TRUNCATE purchase_accounting_observations,purchase_operations,purchase_accounts CASCADE');await admin.end();}
});
