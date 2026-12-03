import {Pool} from 'pg';
import {createHash,randomUUID} from 'node:crypto';
import type {JsonFetch} from './wire.mts';
import {normalizeJobResponse,type AccountingSupplement,type JobResponse,type PurchaseOperation} from './purchase.mts';

const BASE='https://backend.telegraphprotocol.com';
const hash=(s:string)=>createHash('sha256').update(s).digest('hex');
type Row={account_id:string;operation_id:string;request_hash:string;reserved_micro_usdc:string|number;state:PurchaseOperation['state'];job_id:string|null;http_status:number|null;response:JobResponse|null;created_at:Date|string};
const operation=(r:Row):PurchaseOperation=>({id:r.operation_id,requestHash:r.request_hash,reserved:Number(r.reserved_micro_usdc),state:r.state,created_at:new Date(r.created_at).toISOString(),...(r.job_id?{jobId:r.job_id}:{}),...(r.http_status===null?{}:{http_status:r.http_status}),...(r.response?{response:r.response}:{})});

/** Durable shared journal. A row is committed before the sole POST; its dispatch token is never reissued. */
export class PostgresPurchaseJournal {
 readonly pool:Pool; private readonly account:string; private readonly cap:number; private readonly key:string|undefined; private readonly fetch:JsonFetch;
 constructor({databaseUrl,accountId,totalMicroUsdc,apiKey,fetchImpl=fetch}:{databaseUrl:string;accountId:string;totalMicroUsdc:number;apiKey?:string;fetchImpl?:JsonFetch}){
  if(!accountId||accountId.length>200||!Number.isSafeInteger(totalMicroUsdc)||totalMicroUsdc<1)throw Error('Invalid PostgreSQL purchase configuration');
  this.pool=new Pool({connectionString:databaseUrl});this.account=accountId;this.cap=totalMicroUsdc;this.key=apiKey;this.fetch=fetchImpl;
 }
 private async persistJobObservation(id:string,body:JobResponse,{source,httpStatus,accepted=true}:{source:AccountingSupplement['source'];httpStatus?:number;accepted?:boolean}):Promise<{operation:PurchaseOperation;supplement:AccountingSupplement}>{
  const client=await this.pool.connect();let result:{operation:PurchaseOperation;supplement:AccountingSupplement}|undefined;
  try{
   await client.query('BEGIN');
   await client.query('SELECT account_id FROM purchase_accounts WHERE account_id=$1 FOR UPDATE',[this.account]);
   const current=await client.query<Row>('SELECT * FROM purchase_operations WHERE account_id=$1 AND operation_id=$2 FOR UPDATE',[this.account,id]);
   if(!current.rowCount)throw Error('Unknown operation');
   const op=operation(current.rows[0]),cost=body.costUsd??null,reportedMicro=cost===null?null:Math.round(cost*1e6),above=reportedMicro!==null&&reportedMicro>op.reserved;
   const prior=await client.query<{reported_cost_micro_usdc:string|null}>(`SELECT COALESCE(
    (SELECT reported_cost_micro_usdc FROM purchase_accounting_observations WHERE account_id=$1 AND operation_id=$2 AND reported_cost_micro_usdc IS NOT NULL ORDER BY observed_at DESC,observation_id DESC LIMIT 1),
    (SELECT reported_cost_micro_usdc FROM purchase_operations WHERE account_id=$1 AND operation_id=$2)
   ) AS reported_cost_micro_usdc`,[this.account,id]);
   const disagreement=reportedMicro!==null&&prior.rows[0].reported_cost_micro_usdc!==null&&Number(prior.rows[0].reported_cost_micro_usdc)!==reportedMicro;
   const incident=above?'reported_cost_exceeds_reserved_cap':disagreement?'reported_cost_disagrees_with_prior_observation':null;
   const supplement:AccountingSupplement={schema_version:1,observation_id:randomUUID(),observed_at:new Date().toISOString(),operation_id:id,request_hash:op.requestHash,job_id:body.jobId??op.jobId??null,reserved_micro_usdc:op.reserved,job_status:body.status,reported_cost_usd:cost,cost_above_reserved_cap:above,cost_disagreement:disagreement,incident,accounting_state:cost===null?'unknown':'provider_reported',settlement:'unverified',source};
   await client.query('INSERT INTO purchase_accounting_observations(observation_id,account_id,operation_id,reported_cost_micro_usdc,above_cap,cost_disagreement,payload) VALUES($1,$2,$3,$4,$5,$6,$7)',[supplement.observation_id,this.account,id,reportedMicro,above,disagreement,supplement]);
   const newState=accepted?(body.status==='running'?'running':'delivered'):'unknown';
   await client.query(`UPDATE purchase_operations SET
    state=CASE WHEN state='delivered' THEN state ELSE $3 END,
    job_id=CASE WHEN state='delivered' THEN job_id ELSE COALESCE(job_id,$4) END,
    http_status=COALESCE($5,http_status),
    response=CASE WHEN state='delivered' THEN response ELSE $6 END,
    reported_cost_micro_usdc=CASE WHEN state='delivered' THEN reported_cost_micro_usdc ELSE COALESCE($7,reported_cost_micro_usdc) END,updated_at=now()
    WHERE account_id=$1 AND operation_id=$2`,[this.account,id,newState,body.jobId??null,httpStatus??null,body,reportedMicro]);
   if(above||disagreement)await client.query("UPDATE purchase_accounts SET state='incident_hold' WHERE account_id=$1",[this.account]);
   const saved=await client.query<Row>('SELECT * FROM purchase_operations WHERE account_id=$1 AND operation_id=$2',[this.account,id]);
   await client.query('COMMIT');result={operation:operation(saved.rows[0]),supplement};
  }catch(e){await client.query('ROLLBACK');throw e;}finally{client.release();}
  return result!;
 }
 async perform({id,message,maxMicroUsdc}:{id:string;message:string;maxMicroUsdc:number}):Promise<PurchaseOperation>{
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  if(!/^[a-zA-Z0-9_-]{1,100}$/.test(id)||!message||message.length>2000||!Number.isSafeInteger(maxMicroUsdc)||maxMicroUsdc<1)throw Error('Invalid purchase request');
  const requestHash=hash(message),client=await this.pool.connect();let dispatch=false,existing:Row|undefined;
  try{
   await client.query('BEGIN');
   await client.query('INSERT INTO purchase_accounts(account_id,budget_limit_micro_usdc) VALUES($1,$2) ON CONFLICT(account_id) DO NOTHING',[this.account,this.cap]);
   const acct=await client.query<{budget_limit_micro_usdc:string;state:string}>('SELECT budget_limit_micro_usdc,state FROM purchase_accounts WHERE account_id=$1 FOR UPDATE',[this.account]);
   if(Number(acct.rows[0].budget_limit_micro_usdc)!==this.cap)throw Error('Configured budget conflicts with shared account');
   if(acct.rows[0].state!=='open')throw Error('Purchase account is on hold');
   const prior=await client.query<Row>('SELECT * FROM purchase_operations WHERE account_id=$1 AND operation_id=$2',[this.account,id]);
   if(prior.rowCount){existing=prior.rows[0];if(existing.request_hash!==requestHash||Number(existing.reserved_micro_usdc)!==maxMicroUsdc)throw Error('Idempotency conflict');await client.query('COMMIT');return operation(existing);}
   const totals=await client.query<{reserved:string}>('SELECT COALESCE(sum(reserved_micro_usdc),0)::text AS reserved FROM purchase_operations WHERE account_id=$1',[this.account]);
   if(Number(totals.rows[0].reserved)+maxMicroUsdc>this.cap)throw Error('Total budget exceeded');
   const token=randomUUID();
   const inserted=await client.query<Row>(`INSERT INTO purchase_operations(account_id,operation_id,request_hash,reserved_micro_usdc,state,dispatch_token)
    VALUES($1,$2,$3,$4,'unknown',$5) RETURNING *`,[this.account,id,requestHash,maxMicroUsdc,token]);
   // This committed row is the durable dispatch fence. No recovery path may POST it again.
   await client.query('COMMIT');dispatch=true;existing=inserted.rows[0];
  }catch(e){await client.query('ROLLBACK').catch(()=>{});throw e;}finally{client.release();}
  if(!dispatch||!existing)throw Error('Dispatch fence missing');
  let op=operation(existing);
  try{
   const res=await this.fetch(BASE+'/agent/chat',{method:'POST',redirect:'error',headers:{authorization:`Bearer ${this.key}`,'content-type':'application/json'},body:JSON.stringify({message,stream:false,maxSpendUsd:maxMicroUsdc/1e6}),signal:AbortSignal.timeout(100000)});
   const body=normalizeJobResponse(await res.json(),{endpoint:'POST /agent/chat'});
   const saved=await this.persistJobObservation(id,body,{source:'provider_post_response',httpStatus:res.status,accepted:res.ok});op=saved.operation;
  }catch{ /* result may not have been durably saved: return committed unknown, keep cap, never re-POST */ op=operation(existing); }
  return op;
 }
 async reconcile(id:string):Promise<PurchaseOperation>{
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  const got=await this.pool.query<Row>('SELECT * FROM purchase_operations WHERE account_id=$1 AND operation_id=$2',[this.account,id]);if(!got.rowCount)throw Error('Unknown operation');let op=operation(got.rows[0]);
  if(!op.jobId||op.state==='delivered')return op;
  const res=await this.fetch(BASE+'/agent/jobs/'+encodeURIComponent(op.jobId),{redirect:'error',headers:{authorization:`Bearer ${this.key}`},signal:AbortSignal.timeout(20000)});if(!res.ok)throw Error('Job reconciliation failed');
  const body=normalizeJobResponse(await res.json(),{endpoint:'GET /agent/jobs/{jobId}',expectedJobId:op.jobId});return (await this.persistJobObservation(id,body,{source:'authenticated_job_get'})).operation;
 }
 async inspect(id:string):Promise<PurchaseOperation>{
  const got=await this.pool.query<Row>('SELECT * FROM purchase_operations WHERE account_id=$1 AND operation_id=$2',[this.account,id]);
  if(!got.rowCount)throw Error('Unknown operation');return operation(got.rows[0]);
 }
 async refreshAccounting(id:string):Promise<AccountingSupplement>{
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  const got=await this.pool.query<Row>('SELECT * FROM purchase_operations WHERE account_id=$1 AND operation_id=$2',[this.account,id]);if(!got.rowCount)throw Error('Unknown operation');const op=operation(got.rows[0]);
  if(!op.jobId)throw Error('Operation has no job id');
  const res=await this.fetch(BASE+'/agent/jobs/'+encodeURIComponent(op.jobId),{method:'GET',redirect:'error',headers:{authorization:`Bearer ${this.key}`,accept:'application/json'},signal:AbortSignal.timeout(20000)});if(!res.ok)throw Error('Accounting refresh failed');
  const body=normalizeJobResponse(await res.json(),{endpoint:'GET /agent/jobs/{jobId}',expectedJobId:op.jobId});return (await this.persistJobObservation(id,body,{source:'authenticated_job_get'})).supplement;
 }
 async close():Promise<void>{await this.pool.end();}
}
