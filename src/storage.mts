import {Pool,type PoolClient} from 'pg';
import {randomUUID} from 'node:crypto';
import {AsyncLocalStorage} from 'node:async_hooks';
import {CollectiveMemory,capsuleDigest,type Capsule,type Attestation,type Context,type Access} from './memory.mts';

const activeAtomicStorage=new AsyncLocalStorage<MemoryStorage>();

// The caller resolves tenant identity before entering the storage boundary
export class MemoryStorage {
 private pool:Pool;
 #atomicContext?:{tenant:string;client:PoolClient;active:boolean};
 constructor(pool:Pool){this.pool=pool;}
 async transaction<T>(tenant:string,action:(client:PoolClient)=>Promise<T>):Promise<T>{
  if(typeof tenant!=='string'||!tenant.trim())throw Error('Authenticated tenant required');
  if(this.#atomicContext){
   if(!this.#atomicContext.active)throw Error('Atomic storage scope has expired');
   if(tenant!==this.#atomicContext.tenant)throw Error('Atomic storage tenant mismatch');
   return action(this.#atomicContext.client);
  }
  if(activeAtomicStorage.getStore()===this)throw Error('Use the bound storage inside an atomic scope');
  const client=await this.pool.connect();
  try {
   const role=await client.query<{rolsuper:boolean;rolbypassrls:boolean}>('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user');
   if(role.rows[0]?.rolsuper||role.rows[0]?.rolbypassrls)throw Error('Storage role must not bypass RLS');
   await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
   const result=await action(client);await client.query('COMMIT');return result;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
 async atomic<T>(tenant:string,action:(bound:MemoryStorage)=>Promise<T>):Promise<T>{
  if(this.#atomicContext||activeAtomicStorage.getStore()===this)throw Error('Nested atomic storage scopes are not allowed');
  if(typeof tenant!=='string'||!tenant.trim())throw Error('Authenticated tenant required');
  let context:{tenant:string;client:PoolClient;active:boolean}|undefined;
  return this.transaction(tenant,async client=>{
   context={tenant,client,active:true};
   const bound=new MemoryStorage(this.pool);
   bound.#atomicContext=context;
   try{return await activeAtomicStorage.run(this,()=>action(bound));}finally{context.active=false;}
  });
 }
 private validateAccess(access:Access):void{
  if(!access||typeof access.tenant!=='string'||!access.tenant.trim()||typeof access.collective!=='string'||!access.collective.trim())throw Error('Authenticated collective required');
 }
 async publish(access:Access,capsule:Capsule,attestation:Attestation,policy:ConstructorParameters<typeof CollectiveMemory>[0]):Promise<void>{
  this.validateAccess(access);
  if(capsule.scope.tenant!==access.tenant||capsule.scope.collective!==access.collective)throw Error('Scope mismatch');
  new CollectiveMemory(policy).publish(capsule,attestation);
  await this.transaction(access.tenant,async client=>{
   await client.query('INSERT INTO capsules(tenant_id,capsule_id) VALUES($1,$2) ON CONFLICT DO NOTHING',[access.tenant,capsule.capsule_id]);
   // Lock the aggregate so concurrent versions cannot establish different collective owners
   await client.query('SELECT capsule_id FROM capsules WHERE tenant_id=$1 AND capsule_id=$2 FOR UPDATE',[access.tenant,capsule.capsule_id]);
   const foreignVersion=await client.query("SELECT 1 FROM capsule_versions WHERE tenant_id=$1 AND capsule_id=$2 AND (payload->'scope'->>'collective') IS DISTINCT FROM $3 LIMIT 1",[access.tenant,capsule.capsule_id,access.collective]);
   if(foreignVersion.rowCount)throw Error('Scope mismatch');
   await client.query('INSERT INTO capsule_versions(tenant_id,capsule_id,version,payload,payload_digest,attestation) VALUES($1,$2,$3,$4,$5,$6)',[access.tenant,capsule.capsule_id,capsule.version,capsule,capsuleDigest(capsule),attestation]);
   await client.query("INSERT INTO capsule_status(tenant_id,capsule_id,version,status) VALUES($1,$2,$3,'active')",[access.tenant,capsule.capsule_id,capsule.version]);
   await client.query(`INSERT INTO outbox(tenant_id,event_id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,$2,'capsule',$3,$4,$5)`,[access.tenant,randomUUID(),capsule.capsule_id,'capsule.published',{capsule_id:capsule.capsule_id,version:capsule.version}]);
  });
 }
 async revoke(access:Access,id:string,version:number,reason:string):Promise<boolean>{this.validateAccess(access);return this.transaction(access.tenant,async client=>{
  const result=await client.query("UPDATE capsule_status s SET status='revoked',reason=$4 WHERE s.tenant_id=$1 AND s.capsule_id=$2 AND s.version=$3 AND s.status='active' AND EXISTS(SELECT 1 FROM capsule_versions v WHERE v.tenant_id=s.tenant_id AND v.capsule_id=s.capsule_id AND v.version=s.version AND v.payload->'scope'->>'collective'=$5)",[access.tenant,id,version,reason,access.collective]);
  if(!result.rowCount)return false;
  await client.query(`INSERT INTO outbox(tenant_id,event_id,aggregate_type,aggregate_id,event_type,payload) VALUES($1,$2,'capsule',$3,$4,$5)`,[access.tenant,randomUUID(),id,'capsule.revoked',{capsule_id:id,version,reason}]);return true;
 });}
 async list(access:Access):Promise<Array<{payload:Capsule;attestation:Attestation;status:string}>>{this.validateAccess(access);return this.transaction(access.tenant,async client=>(await client.query<{payload:Capsule;attestation:Attestation;status:string}>("SELECT v.payload,v.attestation,s.status FROM capsule_versions v JOIN capsule_status s USING(tenant_id,capsule_id,version) WHERE v.payload->'scope'->>'collective'=$1",[access.collective])).rows);}
 async search(context:Context,access:Access,policy:ConstructorParameters<typeof CollectiveMemory>[0]):Promise<Capsule[]> {
  this.validateAccess(access);
  const rows=await this.list(access),matches:Capsule[]=[];
  for(const row of rows){
   if(row.status!=='active'||row.payload.scope?.collective!==access.collective)continue;
   try {
    const memory=new CollectiveMemory(policy);
    memory.publish(row.payload,row.attestation);
    matches.push(...memory.search(context,access));
   }catch{continue;}
  }
  return matches.sort((a,b)=>b.version-a.version);
 }
 async claimEvents(tenant:string,limit=20):Promise<Array<{event_id:string;event_type:string;payload:Record<string,unknown>;lease_token:string;attempts:number}>> {
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid batch size');
  return this.transaction(tenant,async client=>(await client.query<{event_id:string;event_type:string;payload:Record<string,unknown>;lease_token:string;attempts:number}>(`
   WITH ready AS (SELECT tenant_id,event_id FROM outbox WHERE delivered_at IS NULL AND (lease_until IS NULL OR lease_until<clock_timestamp()) ORDER BY created_at,event_id FOR UPDATE SKIP LOCKED LIMIT $1)
   UPDATE outbox o SET lease_token=$2,lease_until=clock_timestamp()+interval '30 seconds',attempts=o.attempts+1
   FROM ready r WHERE o.tenant_id=r.tenant_id AND o.event_id=r.event_id
   RETURNING o.event_id,o.event_type,o.payload,o.lease_token,o.attempts`,[limit,randomUUID()])).rows);
 }
 async dispatchEvents(tenant:string,handler:(event:{event_id:string;event_type:string;payload:Record<string,unknown>})=>Promise<void>):Promise<{delivered:number;failed:number}> {
  const events=await this.claimEvents(tenant);let delivered=0,failed=0;
  for(const event of events){
   try {await handler(event);if(await this.acknowledgeEvent(tenant,event.event_id,event.lease_token))delivered++;else failed++;}
   catch{failed++;}
  }
  return {delivered,failed};
 }
 async acknowledgeEvent(tenant:string,eventId:string,token:string):Promise<boolean>{return this.transaction(tenant,async client=>{
  const result=await client.query('UPDATE outbox SET delivered_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE event_id=$1 AND lease_token=$2 AND lease_until>clock_timestamp() AND delivered_at IS NULL',[eventId,token]);return result.rowCount===1;
 });}
 async recordOutcome(access:Access,id:string,version:number,outcome:{taskId:string;agentId:string;passed:boolean;evidence:Record<string,unknown>}):Promise<boolean>{this.validateAccess(access);return this.transaction(access.tenant,async client=>{const result=await client.query(`INSERT INTO outcomes(tenant_id,outcome_id,capsule_id,version,task_id,agent_id,passed,evidence) SELECT $1,$2,$3,$4,$5,$6,$7,$8 WHERE EXISTS(SELECT 1 FROM capsule_versions v WHERE v.tenant_id=$1 AND v.capsule_id=$3 AND v.version=$4 AND v.payload->'scope'->>'collective'=$9)`,[access.tenant,randomUUID(),id,version,outcome.taskId,outcome.agentId,outcome.passed,outcome.evidence,access.collective]);return result.rowCount===1;});}
}
