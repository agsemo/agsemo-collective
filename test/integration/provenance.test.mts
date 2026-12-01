import test from 'node:test';
import assert from 'node:assert/strict';
import {Pool} from 'pg';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {MemoryStorage} from '../../src/storage.mts';
import {ProvenanceStorage} from '../../src/provenance-storage.mts';
import {ProvenanceGraph} from '../../src/provenance.mts';
import {runScenario} from '../../src/scenario.mts';
const url=process.env.COLLECTIVE_TEST_DATABASE_URL;
if(!url)throw Error('COLLECTIVE_TEST_DATABASE_URL is required');
test('provenance snapshots survive restart, isolate scopes and reject stale writers',async()=>{
 const admin=new Pool({connectionString:url,max:1});let pool:Pool|undefined;
 try {
  // Shared catalog DDL and grants must not race across integration test processes
  await admin.query('BEGIN');
  await admin.query('SELECT pg_advisory_xact_lock(60261201)');
  await admin.query(await readFile(new URL('../../migrations/004_provenance.sql',import.meta.url),'utf8'));
  await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='collective_graph_test') THEN CREATE ROLE collective_graph_test LOGIN PASSWORD 'collective_graph_test' NOSUPERUSER NOBYPASSRLS; END IF; END $$");
  await admin.query('GRANT USAGE ON SCHEMA public TO collective_graph_test');
  await admin.query('GRANT SELECT,INSERT,UPDATE,DELETE ON provenance_heads,provenance_revisions,provenance_nodes,provenance_edges TO collective_graph_test');
  await admin.query('COMMIT');
  const appUrl=new URL(url!);appUrl.username='collective_graph_test';appUrl.password='collective_graph_test';
  pool=new Pool({connectionString:appUrl.toString()});
  const boundary=new MemoryStorage(pool),storage=new ProvenanceStorage(boundary);
  const a={tenant:randomUUID(),collective:'team-a'};
  const graph=new ProvenanceGraph(a.tenant);
  graph.addNode({kind:'source',id:'source-1'});graph.addNode({kind:'trace',id:'trace-1'});
  graph.addEdge({kind:'derived_from',from:'trace-1',to:'source-1'});
  assert.equal(await storage.save(a,graph,0),1);
  await pool.end();pool=new Pool({connectionString:appUrl.toString()});
  const restartedBoundary=new MemoryStorage(pool),restarted=new ProvenanceStorage(restartedBoundary);
  const loaded=await restarted.load(a);
  assert.equal(loaded.revision,1);assert.deepEqual(loaded.graph.toNodeRows(),graph.toNodeRows());assert.deepEqual(loaded.graph.toEdgeRows(),graph.toEdgeRows());
  for(const scope of [{...a,tenant:randomUUID()},{...a,collective:'team-b'}])assert.equal((await restarted.load(scope)).graph.nodeCount,0);
  await assert.rejects(restarted.save({...a,tenant:randomUUID()},graph,0),/tenant mismatch/);
  await assert.rejects(restarted.save(a,graph,0),/Stale/);
  const concurrent=await Promise.allSettled([restarted.save(a,graph,1),restarted.save(a,graph,1)]);
  assert.equal(concurrent.filter(x=>x.status==='fulfilled').length,1);assert.equal(concurrent.filter(x=>x.status==='rejected').length,1);
  assert.equal((await restarted.load(a)).revision,2);
  const scoped=<T,>(fn:(client:import('pg').PoolClient)=>Promise<T>)=>restartedBoundary.transaction(a.tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",[a.collective]);return fn(client);});
  await assert.rejects(scoped(c=>c.query('UPDATE provenance_nodes SET attrs=$1 WHERE tenant_id=$2',[{},a.tenant])),/append-only/);
  await assert.rejects(scoped(c=>c.query("INSERT INTO provenance_nodes(tenant_id,collective_id,revision,node_id,kind,attrs) VALUES($1,$2,1,'late','source','{}')",[a.tenant,a.collective])),/immutable/);
  await assert.rejects(scoped(async c=>{
   await c.query('INSERT INTO provenance_revisions(tenant_id,collective_id,revision) VALUES($1,$2,999)',[a.tenant,a.collective]);
   await c.query('INSERT INTO provenance_revisions(tenant_id,collective_id,revision) VALUES($1,$2,999)',[a.tenant,'team-b']);
  }),/row-level security/);
  assert.equal((await scoped(c=>c.query('SELECT revision FROM provenance_revisions WHERE revision=999'))).rowCount,0);
  await scoped(async c=>{
   await c.query('INSERT INTO provenance_revisions(tenant_id,collective_id,revision) VALUES($1,$2,3)',[a.tenant,a.collective]);
   await c.query("INSERT INTO provenance_nodes(tenant_id,collective_id,revision,node_id,kind,attrs) VALUES($1,$2,3,'invalid','capsule',$3)",[a.tenant,a.collective,{capsule_id:'x',version:-1}]);
   await c.query('UPDATE provenance_heads SET revision=3 WHERE tenant_id=$1 AND collective_id=$2',[a.tenant,a.collective]);
  });
  await assert.rejects(restarted.load(a),/version/);
  const scenarioScope={tenant:randomUUID(),collective:'scenario-team'};
  const report=await runScenario({seed:'persisted-scenario',access:scenarioScope,provenanceStorage:restarted});
  assert.equal(report.raw.provenance.storage,'postgresql');
  assert.equal(report.raw.provenance.revision,1);
  assert.ok(report.operations?.gates?.length);
  assert.ok(report.operations.gates.every(gate=>gate.status==='passed'));
  await pool.end();pool=new Pool({connectionString:appUrl.toString()});
  const restoredScenario=await new ProvenanceStorage(new MemoryStorage(pool)).load(scenarioScope);
  assert.equal(restoredScenario.revision,report.raw.provenance.revision);
  assert.equal(restoredScenario.graph.nodeCount,report.raw.provenance.nodes);
  assert.equal(restoredScenario.graph.edgeCount,report.raw.provenance.edges);
  assert.deepEqual(restoredScenario.graph.revocationFanout({capsuleId:report.raw.revocation.capsule_id,version:1}),report.raw.revocation.fanout);
  assert.ok(restoredScenario.graph.toNodeRows().every(row=>row.tenant_id===scenarioScope.tenant));
  assert.equal((await new ProvenanceStorage(new MemoryStorage(pool)).load({...scenarioScope,collective:'other'})).revision,0);
  const secondReport=await runScenario({seed:'persisted-scenario-2',access:scenarioScope,provenanceStorage:new ProvenanceStorage(new MemoryStorage(pool))});
  assert.equal(secondReport.raw.provenance.revision,2);
  const persisted=await new MemoryStorage(pool).transaction(scenarioScope.tenant,async client=>{
   await client.query("SELECT set_config('app.collective_id',$1,true)",[scenarioScope.collective]);
   return client.query('SELECT revision::int,count(*)::int AS nodes FROM provenance_nodes WHERE collective_id=$1 GROUP BY revision ORDER BY revision',[scenarioScope.collective]);
  });
  assert.deepEqual(persisted.rows,[{revision:1,nodes:report.raw.provenance.nodes},{revision:2,nodes:secondReport.raw.provenance.nodes}]);
 }finally{if(pool)await pool.end();await admin.end();}
});
