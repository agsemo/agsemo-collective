import {Pool,type PoolClient} from 'pg';
import type {Access} from './memory.mts';
import {MemoryStorage} from './storage.mts';

class LeaseLostError extends Error {}
export type CapsuleNotification={event_id:string;event_type:'capsule.published'|'capsule.revoked';capsule_id:string;version:number;reason:string|null;created_at:Date};

export class OutboxConsumer {
 private readonly pool:Pool;
 private readonly storage:MemoryStorage;
 constructor(pool:Pool){this.pool=pool;this.storage=new MemoryStorage(pool);}

 async drain(tenant:string,limit=20):Promise<{delivered:number;failed:number}> {
  if(typeof tenant!=='string'||!tenant.trim())throw Error('Authenticated tenant required');
  if(!Number.isSafeInteger(limit)||limit<1||limit>100)throw Error('Invalid batch size');
  const events=await this.storage.claimEvents(tenant,limit);let delivered=0,failed=0;
  for(const event of events){
   try{if(await this.consume(tenant,event.event_id,event.lease_token))delivered++;else failed++;}
   catch{failed++;}
  }
  return {delivered,failed};
 }

 async consume(tenant:string,eventId:string,leaseToken:string):Promise<boolean> {
  if(typeof tenant!=='string'||!tenant.trim())throw Error('Authenticated tenant required');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(eventId))throw Error('Invalid event id');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(leaseToken))throw Error('Invalid lease token');
  try{return await this.#transaction(tenant,async client=>{
   const event=await client.query<{event_type:string;aggregate_type:string;aggregate_id:string;payload:Record<string,unknown>}>(
    'SELECT event_type,aggregate_type,aggregate_id,payload FROM outbox WHERE tenant_id=$1 AND event_id=$2 AND lease_token=$3 AND lease_until>clock_timestamp() AND delivered_at IS NULL FOR UPDATE',
    [tenant,eventId,leaseToken]);
   if(!event.rowCount)return false;
   const row=event.rows[0]!;
   if(row.aggregate_type!=='capsule'||!['capsule.published','capsule.revoked'].includes(row.event_type)||!row.payload||typeof row.payload!=='object'||Array.isArray(row.payload))throw Error('Unsupported or malformed outbox event');
   const capsuleId=row.payload.capsule_id,version=row.payload.version;
   if(typeof capsuleId!=='string'||capsuleId!==row.aggregate_id||!Number.isSafeInteger(version)||Number(version)<1)throw Error('Malformed capsule event payload');
   const canonical=await client.query<{collective_id:string;capsule_id:string;version:number;scope:unknown}>(
    "SELECT payload->'scope'->>'collective' AS collective_id,capsule_id,version FROM capsule_versions WHERE tenant_id=$1 AND capsule_id=$2 AND version=$3",
    [tenant,capsuleId,version]);
   if(canonical.rowCount!==1||typeof canonical.rows[0]?.collective_id!=='string'||!canonical.rows[0].collective_id.trim())throw Error('Canonical capsule scope is missing');
   const collective=canonical.rows[0].collective_id;
   await client.query("SELECT set_config('app.collective_id',$1,true)",[collective]);
   const reason=row.event_type==='capsule.revoked'?row.payload.reason:null;
   if(reason!==null&&typeof reason!=='string')throw Error('Malformed revocation reason');
   await client.query(
    `INSERT INTO capsule_notifications(tenant_id,collective_id,event_id,event_type,capsule_id,version,reason)
     VALUES($1,$2,$3,$4,$5,$6,$7) ON CONFLICT(tenant_id,event_id) DO NOTHING`,
    [tenant,collective,eventId,row.event_type,capsuleId,version,reason]);
   const inbox=await client.query<{collective_id:string;event_type:string;capsule_id:string;version:number;reason:string|null}>(
    'SELECT collective_id,event_type,capsule_id,version,reason FROM capsule_notifications WHERE tenant_id=$1 AND event_id=$2',
    [tenant,eventId]);
   const saved=inbox.rows[0];
   if(!saved||saved.collective_id!==collective||saved.event_type!==row.event_type||saved.capsule_id!==capsuleId||saved.version!==Number(version)||saved.reason!==reason)throw Error('Conflicting capsule notification exists');
   const ack=await client.query(
    'UPDATE outbox SET delivered_at=clock_timestamp(),lease_token=NULL,lease_until=NULL WHERE tenant_id=$1 AND event_id=$2 AND lease_token=$3 AND lease_until>clock_timestamp() AND delivered_at IS NULL',
    [tenant,eventId,leaseToken]);
   if(ack.rowCount!==1)throw new LeaseLostError('Outbox lease expired during consumption');
   return true;
  });}catch(error){if(error instanceof LeaseLostError)return false;throw error;}
 }

 async listNotifications(access:Access,limit=100):Promise<CapsuleNotification[]> {
  if(!access||typeof access.tenant!=='string'||!access.tenant.trim()||typeof access.collective!=='string'||!access.collective.trim())throw Error('Authenticated collective required');
  if(!Number.isSafeInteger(limit)||limit<1||limit>1000)throw Error('Invalid notification limit');
  return this.#transaction(access.tenant,async client=>{
   await client.query("SELECT set_config('app.collective_id',$1,true)",[access.collective]);
   return (await client.query<CapsuleNotification>(
    'SELECT event_id,event_type,capsule_id,version,reason,created_at FROM capsule_notifications WHERE tenant_id=$1 AND collective_id=$2 ORDER BY created_at DESC,event_id DESC LIMIT $3',
    [access.tenant,access.collective,limit])).rows;
  });
 }

 async #transaction<T>(tenant:string,action:(client:PoolClient)=>Promise<T>):Promise<T> {
  const client=await this.pool.connect();
  try {
   const role=await client.query<{rolsuper:boolean;rolbypassrls:boolean}>('SELECT rolsuper,rolbypassrls FROM pg_roles WHERE rolname=current_user');
   if(role.rows[0]?.rolsuper||role.rows[0]?.rolbypassrls)throw Error('Storage role must not bypass RLS');
   await client.query('BEGIN');await client.query("SELECT set_config('app.tenant_id',$1,true)",[tenant]);
   const result=await action(client);await client.query('COMMIT');return result;
  }catch(error){await client.query('ROLLBACK');throw error;}finally{client.release();}
 }
}
