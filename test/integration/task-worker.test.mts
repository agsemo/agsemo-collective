import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {MemoryStorage} from '../../src/storage.mts';
import {DurableTaskService} from '../../src/durable-tasks.mts';
import type {Principal} from '../../src/identity.mts';

const url=process.env.COLLECTIVE_TEST_DATABASE_URL;
if(!url)throw Error('COLLECTIVE_TEST_DATABASE_URL must point to a dedicated disposable database');
test('durable task claims survive restart, fence stale workers and stay in scope',{timeout:15_000},async()=>{
 const admin=new Pool({connectionString:url,max:1});let pool:Pool|undefined;
 try {
  await admin.query('BEGIN');await admin.query('SELECT pg_advisory_xact_lock(60261201)');
  for(const name of ['001_memory.sql','002_outbox_leases.sql','003_tasks.sql','005_task_leases.sql'])await admin.query(await readFile(new URL(`../../migrations/${name}`,import.meta.url),'utf8'));
  await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='collective_app_test') THEN CREATE ROLE collective_app_test LOGIN PASSWORD 'collective_app_test' NOSUPERUSER NOBYPASSRLS; END IF; END $$");
  await admin.query('GRANT USAGE ON SCHEMA public TO collective_app_test');await admin.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO collective_app_test');await admin.query('COMMIT');
  const appUrl=new URL(url!);appUrl.username='collective_app_test';appUrl.password='collective_app_test';pool=new Pool({connectionString:appUrl.toString()});
  const storage=new MemoryStorage(pool),tenant=randomUUID(),principal:Principal={tenant,collective:'alpha',agent:'worker',scopes:['tasks:read','tasks:write']},other={...principal,collective:'beta'};
  let executions=0;const service=new DurableTaskService(storage,async()=>{executions++;return {ok:true};});
  const queued=await service.submit(principal,'persist',{kind:'inventory-transfer'});assert.equal(queued.state,'queued');
  assert.equal((await new DurableTaskService(new MemoryStorage(pool),async()=>({ok:true})).get(principal,queued.operation_id)).state,'queued');
  assert.equal(await service.workOne(other),false);
  let release!:()=>void;let entered!:()=>void;const started=new Promise<void>(resolve=>{entered=resolve;}),gate=new Promise<void>(resolve=>{release=resolve;});
  const slow=new DurableTaskService(storage,async()=>{executions++;entered();await gate;return {version:'stale'};});
  const firstWork=slow.workOne(principal,{leaseSeconds:30,maxAttempts:3});await started;
  assert.equal(await service.workOne(principal,{leaseSeconds:30,maxAttempts:3}),false,'concurrent worker must not claim a live lease');
  const lease=await storage.transaction(tenant,c=>c.query<{lease_token:string;attempts:number}>('SELECT lease_token,attempts FROM task_operations WHERE operation_id=$1',[queued.operation_id]));
  assert.equal(lease.rows[0].attempts,1);const oldToken=lease.rows[0].lease_token;
  await admin.query("UPDATE task_operations SET lease_until=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND operation_id=$2",[tenant,queued.operation_id]);
  const replacement=new DurableTaskService(storage,async()=>{executions++;return {version:'fresh'};});
  assert.equal(await replacement.workOne(principal,{leaseSeconds:30,maxAttempts:3}),true);
  release();assert.equal(await firstWork,true);
  const completed=await service.get(principal,queued.operation_id);assert.equal(completed.state,'succeeded');assert.deepEqual(completed.result,{version:'fresh'});assert.equal(completed.attempts,2);
  assert.notEqual(oldToken,completed.lease_token);assert.equal(executions,2);
  const cross=await service.submit(principal,'cross',{kind:'inventory-transfer'});
  assert.equal(await service.workOne(other),false);assert.equal((await service.get(principal,cross.operation_id)).state,'queued');

  const foreignTenant={...principal,tenant:randomUUID(),collective:'alpha'};
  const foreign=await service.submit(foreignTenant,'foreign',{kind:'inventory-transfer'});
  assert.equal(await service.workOne({...principal,collective:'no-jobs'}),false,'worker in another tenant must not claim queued work');
  assert.equal((await service.get(foreignTenant,foreign.operation_id)).state,'queued');
  await assert.rejects(service.workOne({...principal,scopes:['tasks:read']}),e=>e instanceof Error&&'status' in e&&e.status===403);

  const retryPrincipal={...principal,collective:'retry-team'};let failures=0;
  const retryService=new DurableTaskService(storage,async()=>{failures++;throw Error('synthetic runner failure');});
  const retryOp=await retryService.submit(retryPrincipal,'retry',{kind:'inventory-transfer'});
  assert.equal(await retryService.workOne(retryPrincipal,{maxAttempts:2}),true);
  assert.equal((await retryService.get(retryPrincipal,retryOp.operation_id)).state,'queued');
  assert.equal(await retryService.workOne(retryPrincipal,{maxAttempts:2}),true);
  assert.equal((await retryService.get(retryPrincipal,retryOp.operation_id)).state,'failed');
  assert.equal(await retryService.workOne(retryPrincipal,{maxAttempts:2}),false);assert.equal(failures,2);

  const exhaustedPrincipal={...principal,collective:'exhausted-team'};
  const exhausted=await service.submit(exhaustedPrincipal,'exhausted',{kind:'inventory-transfer'});
  await storage.transaction(tenant,c=>c.query("UPDATE task_operations SET state='running',attempts=2,lease_token=$3,lease_until=clock_timestamp()-interval '1 second' WHERE tenant_id=$1 AND operation_id=$2",[tenant,exhausted.operation_id,randomUUID()]));
  const before=executions;assert.equal(await replacement.workOne(exhaustedPrincipal,{maxAttempts:2}),false);
  assert.equal((await service.get(exhaustedPrincipal,exhausted.operation_id)).state,'failed');assert.equal(executions,before,'expired exhausted lease must not invoke runner');
 }finally{if(pool)await pool.end();await admin.end();}
});
