import {Pool,type PoolClient} from 'pg';
import {randomUUID} from 'node:crypto';
import {CollectiveMemory,capsuleDigest,type Capsule,type Attestation} from './memory.mts';

// The caller resolves tenant identity before entering the storage boundary
export class MemoryStorage {
 private pool:Pool;
 constructor(pool:Pool){this.pool=pool;}
 async transaction<T>(tenant:string,action:(client:PoolClient)=>Promise<T>):Promise<T>{
  if(!tenant)throw Error('Authenticated tenant required');
  const client=await this.pool.connect();
  try {
   const role=await client.query<{rolsuper:boolean;rolbypassrls:boolean}>('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user');
   if(role.rows[0]?.rolsuper||role.rows[0]?.rolbypassrls)throw Error('Storage role must not bypass RLS');
   await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
   const result=await action(client);await client.query('COMMIT');return result;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 async publish(tenant:string,capsule:Capsule,attestation:Attestation,policy:ConstructorParameters<typeof CollectiveMemory>[0]):Promise<void>{
  if(capsule.scope.tenant!==tenant)throw Error('Scope mismatch');
  new CollectiveMemory(policy).publish(capsule,attestation);
  await this.transaction(tenant,async client=>{
   await client.query('INSERT INTO capsules(tenant_id,capsule_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[tenant,capsule.capsule_id]);
   await client.query('INSERT INTO capsule_versions(tenant_id,capsule_id,version,payload,payload_digest,attestation) VALUES($1,$2,$3,$4,$5,$6)',[tenant,capsule.capsule_id,capsule.version,capsule,capsuleDigest(capsule),attestation]);
   await client.query("INSERT INTO capsule_status(tenant_id,capsule_id,version,status) VALUES($1,$2,$3,'active')",[tenant,capsule.capsule_id,capsule.version]);
   await client.query(`INSERT INTO outbox(tenant_id,event_id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,$2,'capsule',$3,$4,$5)`,[tenant,randomUUID(),capsule.capsule_id,'capsule.published',{capsule_id:capsule.capsule_id,version:capsule.version}]);
  });
 }
 async revoke(tenant:string,id:string,version:number,reason:string):Promise<boolean>{return this.transaction(tenant,async client=>{
  const result=await client.query("UPDATE capsule_status SET status='revoked',reason=$4 WHERE tenant_id=$1 AND capsule_id=$2 AND version=$3 AND status='active'",[tenant,id,version,reason]);
  if(!result.rowCount)return false;
  await client.query(`INSERT INTO outbox(tenant_id,event_id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,$2,'capsule',$3,$4,$5)`,[tenant,randomUUID(),id,'capsule.revoked',{capsule_id:id,version,reason}]);return true;
 });}
 async list(tenant:string):Promise<Array<{payload:Capsule;attestation:Attestation;status:string}>>{return this.transaction(tenant,async client=>(await client.query<{payload:Capsule;attestation:Attestation;status:string}>('SELECT v.payload,v.attestation,s.status FROM capsule_versions v JOIN capsule_status s USING(tenant_id,capsule_id,version)')).rows);}
 async recordOutcome(tenant:string,id:string,version:number,outcome:{taskId:string;agentId:string;passed:boolean;evidence:Record<string,unknown>}):Promise<void>{await this.transaction(tenant,async client=>{await client.query('INSERT INTO outcomes(tenant_id,outcome_id,capsule_id,version,task_id,agent_id,passed,evidence) VALUES($1,$2,$3,$4,$5,$6,$7,$8)',[tenant,randomUUID(),id,version,outcome.taskId,outcome.agentId,outcome.passed,outcome.evidence]);});}
}
