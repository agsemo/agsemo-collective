import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {setTimeout as delay} from 'node:timers/promises';
import {randomUUID,generateKeyPairSync} from 'node:crypto';
import {Pool} from 'pg';
import {MemoryStorage} from '../../src/storage.mts';
import {OutboxConsumer} from '../../src/outbox-consumer.mts';
import {signCapsule,signAttestation} from '../../src/memory.mts';
const url=process.env.COLLECTIVE_TEST_DATABASE_URL;
if(!url)throw Error('COLLECTIVE_TEST_DATABASE_URL must point to a dedicated disposable database');
test('PostgreSQL outbox consumer deduplicates scoped notices and recovers across worker restarts',{timeout:30000},async()=>{
 const admin=new Pool({connectionString:url,max:1});let pool:Pool|undefined;let worker:ReturnType<typeof spawn>|undefined;let triggerName:string|undefined;let functionName:string|undefined;
 const stopWorker=async()=>{
  if(!worker)return;
  const current=worker;worker=undefined;
  if(current.exitCode!==null||current.signalCode!==null){assert.equal(current.exitCode,0);return;}
  const exited=once(current,'exit');
  let deadline:ReturnType<typeof setTimeout>|undefined;
  const force=setTimeout(()=>current.kill('SIGKILL'),2500);
  try{
   current.kill('SIGTERM');
   const result=await Promise.race([exited,new Promise<never>((_,reject)=>{deadline=setTimeout(()=>reject(Error('Worker did not stop after SIGKILL')),5000);})]);
   assert.equal(result[0],0);
  }finally{clearTimeout(force);clearTimeout(deadline);if(current.exitCode===null&&current.signalCode===null)current.kill('SIGKILL');}
 };
 try{
  await admin.query('BEGIN');await admin.query('SELECT pg_advisory_xact_lock(60261201)');
  for(const name of ['001_memory.sql','002_outbox_leases.sql','006_outbox_inbox.sql'])await admin.query(await readFile(new URL(`../../migrations/${name}`,import.meta.url),'utf8'));
  await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='collective_app_test') THEN CREATE ROLE collective_app_test LOGIN PASSWORD 'collective_app_test' NOSUPERUSER NOBYPASSRLS; END IF; END $$");
  await admin.query('GRANT USAGE ON SCHEMA public TO collective_app_test');
  await admin.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO collective_app_test');
  await admin.query('COMMIT');
  const appUrl=new URL(url);appUrl.username='collective_app_test';appUrl.password='collective_app_test';
  pool=new Pool({connectionString:appUrl.toString()});
  const storage=new MemoryStorage(pool),consumer=new OutboxConsumer(pool),keys=generateKeyPairSync('ed25519'),checker=generateKeyPairSync('ed25519');
  const trust={keys:new Map([['author',keys.publicKey]]),checkerKeys:new Map([['checker',checker.publicKey]])};
  const makeCapsule=(tenant:string,collective:string,id=randomUUID(),version=1)=>signCapsule({kind:'procedure',capsule_id:id,version,scope:{tenant,collective},environment:{domain:'inventory',contract_digest:'v1',contract_version:'v1',runner_fingerprint:'v1',capability_fingerprint:'read'},applicability:{domain:'inventory'},validity:{expires_at:new Date(Date.now()+60000).toISOString()},procedure:{steps:[{op:'return',value:{literal:[]}}]}},keys.privateKey,'author');
  const proof=(capsule:ReturnType<typeof makeCapsule>)=>signAttestation(capsule,{casesPassed:1,casesTotal:1,mode:'synthetic',checkerId:'checker'},checker.privateKey);
  const publish=async(tenant:string,collective:string,id=randomUUID())=>{const capsule=makeCapsule(tenant,collective,id);await storage.publish({tenant,collective},capsule,proof(capsule),trust);return capsule;};
  const tenant=randomUUID(),collective='collective-a',access={tenant,collective},foreign={tenant,collective:'collective-b'},id=randomUUID();
  const capsule=await publish(tenant,collective,id);
  const foreignKeys=await admin.query<{count:string}>("SELECT count(*)::text AS count FROM pg_constraint WHERE conrelid='capsule_notifications'::regclass AND contype='f' AND confrelid IN ('outbox'::regclass,'capsule_versions'::regclass)");assert.equal(foreignKeys.rows[0]?.count,'2');
  await assert.rejects(storage.transaction(tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",[collective]);return client.query('INSERT INTO capsule_notifications(tenant_id,collective_id,event_id,event_type,capsule_id,version) VALUES($1,$2,$3,$4,$5,1)',[tenant,collective,randomUUID(),'capsule.published',capsule.capsule_id]);}),/foreign key constraint/);
  assert.equal(await storage.revoke(access,id,1,'schema changed'),true);
  const drained=await consumer.drain(tenant,100);assert.deepEqual(drained,{delivered:2,failed:0});
  const notices=await consumer.listNotifications(access,100);assert.deepEqual(new Set(notices.map(row=>row.event_type)),new Set(['capsule.published','capsule.revoked']));
  assert.equal(notices.find(row=>row.event_type==='capsule.revoked')?.reason,'schema changed');assert.equal((await consumer.listNotifications(foreign)).length,0);
  assert.equal((await consumer.listNotifications({tenant:randomUUID(),collective})).length,0);
  await assert.rejects(consumer.listNotifications(access,0),/Invalid notification limit/);
  // Exercise the database policy without application-level collective predicates
  const raw=await storage.transaction(tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",[foreign.collective]);return client.query('SELECT event_id FROM capsule_notifications');});
  assert.equal(raw.rowCount,0);
  await assert.rejects(storage.transaction(tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",[collective]);return client.query('UPDATE capsule_notifications SET reason=$1 WHERE event_id=$2',['changed',notices[0]!.event_id]);}),/immutable/);
  // An expired lease during the inbox write must roll back both the notice and acknowledgement
  const rollbackCapsule=await publish(tenant,collective);
  const claim=(await storage.claimEvents(tenant,1))[0]!;
  assert.equal(claim.event_id, (await storage.transaction(tenant,c=>c.query<{event_id:string}>('SELECT event_id FROM outbox WHERE aggregate_id=$1',[rollbackCapsule.capsule_id]))).rows[0]!.event_id);
  triggerName=`test_expire_outbox_${randomUUID().replaceAll('-','')}`;functionName=`test_expire_fn_${randomUUID().replaceAll('-','')}`;
  await admin.query(`CREATE FUNCTION ${functionName}() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN UPDATE outbox SET lease_until=clock_timestamp()-interval '1 second' WHERE tenant_id=NEW.tenant_id AND event_id=NEW.event_id; RETURN NEW; END $$`);
  await admin.query(`CREATE TRIGGER ${triggerName} BEFORE INSERT ON capsule_notifications FOR EACH ROW WHEN (NEW.tenant_id='${tenant}' AND NEW.event_id='${claim.event_id}') EXECUTE FUNCTION ${functionName}()`);
  assert.equal(await consumer.consume(tenant,claim.event_id,claim.lease_token),false);
  const rollbackState=await admin.query<{delivered_at:Date|null;lease_token:string|null}>('SELECT delivered_at,lease_token FROM outbox WHERE tenant_id=$1 AND event_id=$2',[tenant,claim.event_id]);
  assert.equal(rollbackState.rows[0]?.delivered_at,null);assert.equal(rollbackState.rows[0]?.lease_token,claim.lease_token);
  assert.equal((await consumer.listNotifications(access)).length,2);
  await admin.query(`DROP TRIGGER ${triggerName} ON capsule_notifications`);triggerName=undefined;await admin.query(`DROP FUNCTION ${functionName}`);functionName=undefined;
  assert.equal(await consumer.consume(tenant,claim.event_id,claim.lease_token),true);
  assert.equal((await consumer.listNotifications(access)).length,3);
  // A stale token cannot create a notice
  const staleCapsule=await publish(tenant,collective);
  const stale=(await storage.claimEvents(tenant,1))[0]!;
  await storage.transaction(tenant,c=>c.query("UPDATE outbox SET lease_until=clock_timestamp()-interval '1 second' WHERE event_id=$1",[stale.event_id]));
  const countBefore=(await consumer.listNotifications(access)).length;
  assert.equal(await consumer.consume(tenant,stale.event_id,stale.lease_token),false);
  assert.equal((await consumer.listNotifications(access)).length,countBefore);
  // Existing matching inbox record is deduplicated and the reclaimed event can be acknowledged
  const retry=(await storage.claimEvents(tenant,1))[0]!;assert.equal(retry.event_id,stale.event_id);
  await storage.transaction(tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",[collective]);await client.query('INSERT INTO capsule_notifications(tenant_id,collective_id,event_id,event_type,capsule_id,version,reason) VALUES($1,$2,$3,$4,$5,1,NULL)',[tenant,collective,retry.event_id,'capsule.published',staleCapsule.capsule_id]);});
  assert.equal(await consumer.consume(tenant,retry.event_id,retry.lease_token),true);
  assert.equal((await consumer.listNotifications(access)).length,countBefore+1);
  // Conflicting pre-existing inbox state fails closed and leaves the event pending
  const collision=await publish(tenant,collective);
  const collisionEvent=(await storage.claimEvents(tenant,1))[0]!;
  await storage.transaction(tenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",[foreign.collective]);await client.query('INSERT INTO capsule_notifications(tenant_id,collective_id,event_id,event_type,capsule_id,version,reason) VALUES($1,$2,$3,$4,$5,1,NULL)',[tenant,foreign.collective,collisionEvent.event_id,'capsule.published',collision.capsule_id]);});
  await assert.rejects(consumer.consume(tenant,collisionEvent.event_id,collisionEvent.lease_token),/Conflicting capsule notification/);
  const collisionState=await admin.query<{delivered_at:Date|null}>('SELECT delivered_at FROM outbox WHERE tenant_id=$1 AND event_id=$2',[tenant,collisionEvent.event_id]);assert.equal(collisionState.rows[0]?.delivered_at,null);
  // Parallel drainers claim disjoint rows; each event produces one notice
  const concurrentIds=[randomUUID(),randomUUID()];for(const item of concurrentIds)await publish(tenant,collective,item);
  const concurrent=await Promise.all([consumer.drain(tenant,100),consumer.drain(tenant,100)]);
  assert.equal(concurrent.reduce((sum,result)=>sum+result.delivered,0),2);
  // Unknown event types remain pending for operator inspection
  const poisonTenant=randomUUID(),poisonId=randomUUID();await storage.transaction(poisonTenant,client=>client.query("INSERT INTO outbox(tenant_id,event_id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,$2,'capsule',$3,'capsule.unknown',$4)",[poisonTenant,poisonId,randomUUID(),{}]));
  const poison=(await storage.claimEvents(poisonTenant,1))[0]!;assert.equal(poison.event_id,poisonId);
  await assert.rejects(consumer.consume(poisonTenant,poison.event_id,poison.lease_token),/Unsupported or malformed outbox event/);
  const poisonState=await admin.query<{delivered_at:Date|null}>('SELECT delivered_at FROM outbox WHERE tenant_id=$1 AND event_id=$2',[poisonTenant,poisonId]);assert.equal(poisonState.rows[0]?.delivered_at,null);
  // A fresh worker process resumes delivery after restart and emits the later revocation once
  const workerTenant=randomUUID(),workerCollective='worker-team',workerCapsule=await publish(workerTenant,workerCollective);
  const workerUrl=appUrl.toString(),script=new URL('../../scripts/outbox-worker.mts',import.meta.url);
  const startWorker=()=>{worker=spawn(process.execPath,[script.pathname],{env:{...process.env,DATABASE_URL:workerUrl,MEMORY_TENANT:workerTenant,OUTBOX_POLL_MS:'50',OUTBOX_BATCH_SIZE:'10'},stdio:'ignore'});return worker;};
  const awaitCount=async(expected:number)=>{const end=Date.now()+5000;while(Date.now()<end){const rows=await consumer.listNotifications({tenant:workerTenant,collective:workerCollective},100);if(rows.length>=expected)return rows;await delay(50);}throw Error(`Worker did not deliver ${expected} notices`);};
  startWorker();assert.equal((await awaitCount(1)).length,1);await stopWorker();
  assert.equal(await storage.revoke({tenant:workerTenant,collective:workerCollective},workerCapsule.capsule_id,1,'worker restart check'),true);
  startWorker();const afterRestart=await awaitCount(2);assert.equal(afterRestart.length,2);assert.ok(afterRestart.some(row=>row.event_type==='capsule.revoked'));
  await stopWorker();assert.equal((await consumer.listNotifications({tenant:workerTenant,collective:workerCollective},100)).length,2);
  // Separate collective cannot see the worker team's inbox, even through raw SQL
  const hidden=await storage.transaction(workerTenant,async client=>{await client.query("SELECT set_config('app.collective_id',$1,true)",['other-team']);return client.query('SELECT event_id FROM capsule_notifications');});assert.equal(hidden.rowCount,0);
 }finally{if(triggerName)await admin.query(`DROP TRIGGER IF EXISTS ${triggerName} ON capsule_notifications`).catch(()=>{});if(functionName)await admin.query(`DROP FUNCTION IF EXISTS ${functionName}()`).catch(()=>{});if(worker)await stopWorker().catch(()=>worker?.kill('SIGKILL'));if(pool)await pool.end();await admin.end();}
});
