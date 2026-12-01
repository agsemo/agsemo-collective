import {runDemo} from '../../src/demo.mts';
import test from 'node:test';
import assert from 'node:assert/strict';
import {readFile} from 'node:fs/promises';
import {generateKeyPairSync,randomUUID} from 'node:crypto';
import {Pool} from 'pg';
import {MemoryStorage} from '../../src/storage.mts';
import {signCapsule,signAttestation} from '../../src/memory.mts';
const url=process.env.COLLECTIVE_TEST_DATABASE_URL;
if(!url)throw Error('COLLECTIVE_TEST_DATABASE_URL must point to a dedicated disposable database');
test('PostgreSQL enforces tenant isolation, immutable versions and durable revocation',async()=>{
 const admin=new Pool({connectionString:url});let pool:Pool|undefined;
 try {
  await admin.query(await readFile(new URL('../../migrations/001_memory.sql',import.meta.url),'utf8'));
  await admin.query("DO $$ BEGIN IF NOT EXISTS(SELECT FROM pg_roles WHERE rolname='collective_app_test') THEN CREATE ROLE collective_app_test LOGIN PASSWORD 'collective_app_test' NOSUPERUSER NOBYPASSRLS; END IF; END $$");
  await admin.query('GRANT USAGE ON SCHEMA public TO collective_app_test');
  await admin.query('GRANT SELECT,INSERT,UPDATE,DELETE ON ALL TABLES IN SCHEMA public TO collective_app_test');
  const appUrl=new URL(url!);appUrl.username='collective_app_test';appUrl.password='collective_app_test';
  pool=new Pool({connectionString:appUrl.toString()});
  const storage=new MemoryStorage(pool),author=generateKeyPairSync('ed25519'),checker=generateKeyPairSync('ed25519');
  const tenant=randomUUID(),id=randomUUID();
  const capsule=signCapsule({kind:'procedure',capsule_id:id,version:1,scope:{tenant,collective:'team'},environment:{domain:'inventory',contract_digest:'v1',contract_version:'v1',runner_fingerprint:'v1',capability_fingerprint:'read'},applicability:{domain:'inventory'},validity:{expires_at:new Date(Date.now()+60000).toISOString()},procedure:{steps:[{op:'return',value:{literal:[]}}]}},author.privateKey,'author');
  const attestation=signAttestation(capsule,{casesPassed:1,casesTotal:1,mode:'synthetic',checkerId:'checker'},checker.privateKey);
  await storage.publish(tenant,capsule,attestation,{keys:new Map([['author',author.publicKey]]),checkerKeys:new Map([['checker',checker.publicKey]])});
  assert.equal((await storage.list(tenant)).length,1);assert.equal((await storage.list(randomUUID())).length,0);
  await assert.rejects(storage.transaction(tenant,c=>c.query('UPDATE capsule_versions SET payload=$1 WHERE capsule_id=$2',[{},id])),/immutable/);
  await assert.rejects(storage.transaction(tenant,c=>c.query('INSERT INTO capsules(tenant_id,capsule_id) VALUES($1,$2)',[randomUUID(),randomUUID()])),/row-level security/);
  assert.equal(await storage.revoke(tenant,id,1,'schema changed'),true);
  await pool.end();pool=new Pool({connectionString:appUrl.toString()});
  assert.equal((await new MemoryStorage(pool).list(tenant))[0].status,'revoked');
  const count=await new MemoryStorage(pool).transaction(tenant,c=>c.query('SELECT count(*)::int AS n FROM outbox'));
  assert.equal(count.rows[0].n,2);
  const report=await runDemo({storage:new MemoryStorage(pool)});
  assert.equal(report.storage,'postgresql');
  const stored=(await new MemoryStorage(pool).list('demo')).find(row=>row.payload.capsule_id===report.capsule.capsule_id);
  assert.equal(stored?.status,'revoked');
 }finally{if(pool)await pool.end();await admin.end();}
});
