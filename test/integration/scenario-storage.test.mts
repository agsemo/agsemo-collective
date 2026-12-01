import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {MemoryStorage} from '../../src/storage.mts';
import {ScenarioStorage} from '../../src/scenario-storage.mts';
import {ProvenanceStorage} from '../../src/provenance-storage.mts';
import {runScenario} from '../../src/scenario.mts';
import type {ScenarioReport} from '../../src/scenario.mts';
import type {ScenarioPublication} from '../../src/scenario-storage.mts';

const url=process.env.COLLECTIVE_TEST_DATABASE_URL;
if(!url)throw Error('COLLECTIVE_TEST_DATABASE_URL must point to a dedicated disposable database');

test('completed scenario lifecycle, outcomes, graph and report commit atomically and restore by scope',{timeout:30_000},async()=>{
 const admin=new Pool({connectionString:url,max:1});let pool:Pool|undefined;
 try{
  await admin.query('BEGIN');await admin.query('SELECT pg_advisory_xact_lock(60261201)');
  for(const name of ['001_memory.sql','002_outbox_leases.sql','004_provenance.sql','007_scenario_runs.sql'])await admin.query(await readFile(new URL(`../../migrations/${name}`,import.meta.url),'utf8'));
  await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='collective_app_test') THEN CREATE ROLE collective_app_test LOGIN PASSWORD 'collective_app_test' NOSUPERUSER NOBYPASSRLS; END IF; END $$");
  await admin.query('GRANT USAGE ON SCHEMA public TO collective_app_test');
  await admin.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO collective_app_test');
  await admin.query('GRANT USAGE,SELECT ON ALL SEQUENCES IN SCHEMA public TO collective_app_test');
  await admin.query('COMMIT');

  const appUrl=new URL(url);appUrl.username='collective_app_test';appUrl.password='collective_app_test';
  pool=new Pool({connectionString:appUrl.toString()});
  const boundary=new MemoryStorage(pool),scenarios=new ScenarioStorage(boundary);
  const access={tenant:randomUUID(),collective:'scenario-team'};
  let capturedPublications:ScenarioPublication[]=[];
  const captureStorage={load:scenarios.load.bind(scenarios),saveCompleted:(scope:typeof access,graph:Parameters<ScenarioStorage['saveCompleted']>[1],revision:number,value:ScenarioReport,publications:ScenarioPublication[])=>{capturedPublications=publications;return scenarios.saveCompleted(scope,graph,revision,value,publications);}};
  const report=await runScenario({seed:'atomic-scenario-storage',access,scenarioStorage:captureStorage});
  assert.equal(report.raw.provenance.storage,'postgresql');assert.equal(report.raw.provenance.revision,1);
  assert.deepEqual(report.raw.persistence,{storage:'postgresql',atomic:true});
  assert.ok(report.raw.persistence);
  assert.deepEqual(await scenarios.load(access),{revision:1});
  const savedGraph=await new ProvenanceStorage(boundary).load(access);
  await assert.rejects(scenarios.saveCompleted(access,savedGraph.graph,1,report,[]),/publication bundle/);
  const tamperedReport={...report,capsules:report.capsules!.map((capsule,index)=>index?capsule:{...capsule,digest:'0'.repeat(64)})};
  await assert.rejects(scenarios.saveCompleted(access,savedGraph.graph,1,tamperedReport,capturedPublications),/lifecycle does not match report/);
  assert.deepEqual(await scenarios.getRun(access,report.run_id),report);
  assert.equal(await scenarios.getRun({...access,tenant:randomUUID()},report.run_id),null);
  assert.equal(await scenarios.getRun({...access,collective:'another-team'},report.run_id),null);

  const rows=await boundary.transaction(access.tenant,async client=>{
   await client.query("SELECT set_config('app.collective_id',$1,true)",[access.collective]);
   const run=await client.query<{report:ScenarioReport;lifecycle_snapshots:Record<string,unknown>;verification_keys:Record<string,unknown>}>('SELECT report,lifecycle_snapshots,verification_keys FROM scenario_runs WHERE tenant_id=$1 AND collective_id=$2',[access.tenant,access.collective]);
   const capsules=await client.query<{count:string}>('SELECT count(*)::text count FROM capsule_versions WHERE tenant_id=$1',[access.tenant]);
   const outcomes=await client.query<{count:string}>('SELECT count(*)::text count FROM outcomes WHERE tenant_id=$1',[access.tenant]);
   const statuses=await client.query<{status:string;count:string}>('SELECT status,count(*)::text count FROM capsule_status WHERE tenant_id=$1 GROUP BY status',[access.tenant]);
   const outbox=await client.query<{event_type:string;count:string}>('SELECT event_type,count(*)::text count FROM outbox WHERE tenant_id=$1 GROUP BY event_type',[access.tenant]);
   return {run:run.rows[0],capsules:capsules.rows[0]?.count,outcomes:outcomes.rows[0]?.count,statuses:Object.fromEntries(statuses.rows.map(row=>[row.status,row.count])),outbox:Object.fromEntries(outbox.rows.map(row=>[row.event_type,row.count]))};
  });
  assert.equal(rows.capsules,'2');assert.equal(rows.outcomes,'3');assert.deepEqual(rows.statuses,{active:'1',revoked:'1'});
  assert.deepEqual(rows.outbox,{'capsule.published':'2','capsule.revoked':'1'});
  assert.equal(Object.keys(rows.run!.lifecycle_snapshots).length,2);
  assert.equal(Object.keys(rows.run!.verification_keys).length,2);
  for(const keys of Object.values(rows.run!.verification_keys) as Array<{authors:Record<string,string>;checkers:Record<string,string>}>)
   for(const pem of [...Object.values(keys.authors),...Object.values(keys.checkers)])assert.match(pem,/BEGIN PUBLIC KEY/);
  assert.ok(!JSON.stringify(rows.run!.verification_keys).includes('PRIVATE KEY'));
  assert.deepEqual(rows.run!.report,report);

  const hidden=await boundary.transaction(access.tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",['another-team']);return client.query('SELECT run_id FROM scenario_runs');});
  assert.equal(hidden.rowCount,0);
  await assert.rejects(boundary.transaction(access.tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",[access.collective]);return client.query('UPDATE scenario_runs SET report=$1 WHERE run_id=$2',[{},report.run_id]);}),/immutable/);

  let escaped:MemoryStorage|undefined;
  await boundary.atomic(access.tenant,async bound=>{
   escaped=bound;
   await assert.rejects(boundary.transaction(access.tenant,async()=>undefined),/Use the bound storage/);
   await assert.rejects(boundary.atomic(access.tenant,async()=>undefined),/Nested atomic/);
   await assert.rejects(bound.atomic(access.tenant,async()=>undefined),/Nested atomic/);
   await bound.transaction(access.tenant,async()=>undefined);
   await assert.rejects(bound.transaction(randomUUID(),async()=>undefined),/tenant mismatch/);
  });
  await assert.rejects(escaped!.transaction(access.tenant,async()=>undefined),/expired/);

  // Fail after graph CAS and all publication writes by colliding on the immutable run id
  const before=await scenarios.load(access);
  const beforeCounts=await boundary.transaction(access.tenant,async client=>{
   await client.query("SELECT set_config('app.collective_id',$1,true)",[access.collective]);
   const result=await client.query<{capsules:string;outcomes:string;outbox:string;runs:string;revisions:string;nodes:string;edges:string}>('SELECT (SELECT count(*) FROM capsule_versions WHERE tenant_id=$1) capsules,(SELECT count(*) FROM outcomes WHERE tenant_id=$1) outcomes,(SELECT count(*) FROM outbox WHERE tenant_id=$1) outbox,(SELECT count(*) FROM scenario_runs WHERE tenant_id=$1) runs,(SELECT count(*) FROM provenance_revisions WHERE tenant_id=$1) revisions,(SELECT count(*) FROM provenance_nodes WHERE tenant_id=$1) nodes,(SELECT count(*) FROM provenance_edges WHERE tenant_id=$1) edges',[access.tenant]);return result.rows[0]!;
  });
  const duplicateRunStorage={
   load:(scope:typeof access)=>scenarios.load(scope),
   saveCompleted:(scope:typeof access,graph:Parameters<ScenarioStorage['saveCompleted']>[1],revision:number,value:ScenarioReport,publications:Parameters<ScenarioStorage['saveCompleted']>[4])=>scenarios.saveCompleted(scope,graph,revision,{...value,run_id:report.run_id},publications),
  };
  await assert.rejects(runScenario({seed:'atomic-rollback-probe',access,scenarioStorage:duplicateRunStorage}),/scenario_runs_pkey|duplicate key/i);
  assert.deepEqual(await scenarios.load(access),before);
  const afterCounts=await boundary.transaction(access.tenant,async client=>{
   await client.query("SELECT set_config('app.collective_id',$1,true)",[access.collective]);
   const result=await client.query<{capsules:string;outcomes:string;outbox:string;runs:string;revisions:string;nodes:string;edges:string}>('SELECT (SELECT count(*) FROM capsule_versions WHERE tenant_id=$1) capsules,(SELECT count(*) FROM outcomes WHERE tenant_id=$1) outcomes,(SELECT count(*) FROM outbox WHERE tenant_id=$1) outbox,(SELECT count(*) FROM scenario_runs WHERE tenant_id=$1) runs,(SELECT count(*) FROM provenance_revisions WHERE tenant_id=$1) revisions,(SELECT count(*) FROM provenance_nodes WHERE tenant_id=$1) nodes,(SELECT count(*) FROM provenance_edges WHERE tenant_id=$1) edges',[access.tenant]);return result.rows[0]!;
  });
  assert.deepEqual(afterCounts,beforeCounts);

  // Two independently completed runs that read the same graph head have one CAS winner
  let arrivals=0,release!:()=>void;
  const bothLoaded=new Promise<void>(resolve=>{release=resolve;});
  const synchronizedStorage={
   load:async(scope:typeof access)=>{const current=await scenarios.load(scope);arrivals++;if(arrivals===2)release();await bothLoaded;return current;},
   saveCompleted:scenarios.saveCompleted.bind(scenarios),
  };
  const concurrent=await Promise.allSettled([
   runScenario({seed:'atomic-race-a',access,scenarioStorage:synchronizedStorage}),
   runScenario({seed:'atomic-race-b',access,scenarioStorage:synchronizedStorage}),
  ]);
  assert.equal(concurrent.filter(item=>item.status==='fulfilled').length,1);
  const rejected=concurrent.find(item=>item.status==='rejected');assert.ok(rejected?.status==='rejected');assert.match(String(rejected.reason),/Stale provenance revision/);
  assert.equal((await scenarios.load(access)).revision,2);
  await pool.end();pool=new Pool({connectionString:appUrl.toString()});
  const restarted=new ScenarioStorage(new MemoryStorage(pool));
  assert.deepEqual(await restarted.getRun(access,report.run_id),report);
  assert.equal((await new ProvenanceStorage(new MemoryStorage(pool)).load(access)).revision,2);
 }finally{if(pool)await pool.end();await admin.end();}
});
