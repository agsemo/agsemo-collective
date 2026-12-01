import type {PoolClient} from 'pg';
import type {KeyObject} from 'node:crypto';
import {CollectiveMemory,capsuleDigest,type Access,type Attestation,type Capsule} from './memory.mts';
import type {LifecycleStatus} from './lifecycle.mts';
import {ProvenanceGraph} from './provenance.mts';
import {ProvenanceStorage} from './provenance-storage.mts';
import type {ScenarioReport} from './scenario.mts';
import {MemoryStorage} from './storage.mts';

export type ScenarioPublication={
 capsule:Capsule;
 attestation:Attestation;
 policy:ConstructorParameters<typeof CollectiveMemory>[0];
 lifecycle:LifecycleStatus;
 outcomes:Array<{taskId:string;agentId:string;passed:boolean;evidence:Record<string,unknown>}>;
};

type StoredScenario=ScenarioReport&{raw:ScenarioReport['raw']&{persistence?:{storage:'postgresql';atomic:true}}};

export class ScenarioStorage {
 private readonly storage:MemoryStorage;
 constructor(storage:MemoryStorage){this.storage=storage;}

 async load(access:Access):Promise<{revision:number}>{
  this.#validateAccess(access);
  const {revision}=await new ProvenanceStorage(this.storage).load(access);
  return {revision};
 }

 async saveCompleted(access:Access,graph:ProvenanceGraph,expectedRevision:number,report:ScenarioReport,publications:ScenarioPublication[]):Promise<ScenarioReport>{
  this.#validateAccess(access);
  if(!(graph instanceof ProvenanceGraph)||graph.tenant!==access.tenant)throw Error('Scenario provenance tenant mismatch');
  if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0)throw Error('Invalid expected provenance revision');
  if(!report||typeof report!=='object'||!report.raw||typeof report.run_id!=='string'||!report.run_id||!Array.isArray(publications))throw Error('Invalid completed scenario');
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(report.run_id))throw Error('Invalid scenario run id');
  if(report.raw.provenance.storage!=='postgresql')throw Error('Completed report must declare PostgreSQL provenance');
  const serializedReport=JSON.stringify(report);
  if(typeof serializedReport!=='string'||Buffer.byteLength(serializedReport)>10*1024*1024)throw Error('Scenario report is not serializable or exceeds 10 MiB');

  const persisted=JSON.parse(serializedReport) as StoredScenario;
  const lifecycleSnapshots:Record<string,LifecycleStatus>={};
  const verificationKeys:Record<string,{authors:Record<string,string>;checkers:Record<string,string>}> = Object.create(null) as Record<string,{authors:Record<string,string>;checkers:Record<string,string>}>;
  const capsuleIds=new Set<string>();
  const reportCapsules=new Map((report.capsules??[]).map(entry=>[`${entry.capsule_id}:${entry.version}`,entry]));
  const reportLifecycles=report.raw.capsule_lifecycle;
  if(reportCapsules.size!==(report.capsules??[]).length||publications.length===0||publications.length!==reportCapsules.size||publications.length!==Object.keys(reportLifecycles).length)throw Error('Completed report and publication bundle do not match');
  const taskById=new Map((report.tasks??[]).map(task=>[task.task_id,task]));
  const recordedOutcomes=new Set<string>();
  for(const publication of publications){
   const {capsule,attestation,lifecycle,policy}=publication;
   if(!capsule||capsule.scope?.tenant!==access.tenant||capsule.scope?.collective!==access.collective)throw Error('Scenario capsule scope mismatch');
   if(!lifecycle||lifecycle.version!==capsule.version||lifecycle.digest!==capsuleDigest(capsule)||!['published','revoked'].includes(lifecycle.state))throw Error('Unsupported or inconsistent scenario lifecycle');
   if(capsuleIds.has(capsule.capsule_id))throw Error('Duplicate scenario capsule');
   capsuleIds.add(capsule.capsule_id);
   const key=`${capsule.capsule_id}:${capsule.version}`;
   const reportEntry=reportCapsules.get(key),reportLifecycle=reportLifecycles[capsule.capsule_id];
   const expectedState=lifecycle.state==='published'?'active':lifecycle.state;
   if(!reportEntry||reportEntry.digest!==lifecycle.digest||reportEntry.lifecycle_state!==expectedState||!reportLifecycle||reportLifecycle.state!==lifecycle.state||!reportLifecycle.history.length)throw Error('Scenario capsule lifecycle does not match report');
   if(!Array.isArray(publication.outcomes)||!publication.outcomes.length)throw Error('Scenario capsule outcomes are required');
   for(const outcome of publication.outcomes){
    const task=taskById.get(outcome.taskId);
    if(!outcome.taskId||!outcome.agentId||typeof outcome.passed!=='boolean'||!outcome.evidence||typeof outcome.evidence!=='object'||Array.isArray(outcome.evidence)||!task||task.agent!==outcome.agentId||!['succeeded','failed'].includes(task.outcome.status)||(task.outcome.status==='succeeded')!==outcome.passed||recordedOutcomes.has(outcome.taskId))throw Error('Scenario outcome does not match report');
    recordedOutcomes.add(outcome.taskId);
   }
   lifecycleSnapshots[key]=structuredClone(lifecycle);
   const authors=this.#publicKeyMap(policy.keys),checkers=this.#publicKeyMap(policy.checkerKeys??new Map());
   if(!authors[capsule.integrity.key_id]||!checkers[attestation.checker_id])throw Error('Author and checker public keys must be present in verification policy');
   verificationKeys[`${capsule.capsule_id}:${capsule.version}`]={authors:{[capsule.integrity.key_id]:authors[capsule.integrity.key_id]!},checkers:{[attestation.checker_id]:checkers[attestation.checker_id]!}};
  }
  if(recordedOutcomes.size!==3||!['A','B','C'].every(agent=>[...recordedOutcomes].some(id=>taskById.get(id)?.agent===agent)))throw Error('Scenario publication bundle must include the A, B and C outcomes');
  const lifecycleJson=JSON.stringify(lifecycleSnapshots);
  if(Buffer.byteLength(lifecycleJson)>5*1024*1024)throw Error('Scenario lifecycle snapshot exceeds 5 MiB');

  return this.storage.atomic(access.tenant,async bound=>{
   for(const publication of publications){
    await bound.publish(access,publication.capsule,publication.attestation,publication.policy);
    for(const outcome of publication.outcomes){
     if(!await bound.recordOutcome(access,publication.capsule.capsule_id,publication.capsule.version,outcome))throw Error('Scenario outcome scope mismatch');
    }
    if(publication.lifecycle.state==='revoked'){
     const reason=publication.lifecycle.revocation?.reason;
     if(typeof reason!=='string'||!reason.trim())throw Error('Revoked scenario capsule requires a reason');
     if(!await bound.revoke(access,publication.capsule.capsule_id,publication.capsule.version,reason))throw Error('Scenario capsule revocation failed');
    }
   }
   const revision=await new ProvenanceStorage(bound).save(access,graph,expectedRevision);
   persisted.raw.provenance={...persisted.raw.provenance,storage:'postgresql',revision};
   persisted.raw.persistence={storage:'postgresql',atomic:true};
   await bound.transaction(access.tenant,client=>this.#insertRun(client,access,persisted,revision,lifecycleJson,JSON.stringify(verificationKeys)));
   return persisted;
  });
 }

 async getRun(access:Access,runId:string):Promise<ScenarioReport|null>{
  this.#validateAccess(access);
  if(!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(runId))throw Error('Invalid scenario run id');
  return this.storage.transaction(access.tenant,async client=>{
   await client.query("SELECT set_config('app.collective_id',$1,true)",[access.collective]);
   const row=await client.query<{report:ScenarioReport}>(`SELECT report FROM scenario_runs WHERE tenant_id=$1 AND collective_id=$2 AND run_id=$3`,[access.tenant,access.collective,runId]);
   return row.rows[0]?structuredClone(row.rows[0].report):null;
  });
 }

 #validateAccess(access:Access):void{
  if(!access||typeof access.tenant!=='string'||!access.tenant.trim()||typeof access.collective!=='string'||!access.collective.trim())throw Error('Authenticated collective required');
 }

 #publicKeyMap(registry:ConstructorParameters<typeof CollectiveMemory>[0]['keys']|ReadonlyMap<string,KeyObject>):Record<string,string>{
  const entries=registry instanceof Map?[...registry.entries()]:Object.entries(registry);
  const result:Record<string,string>=Object.create(null) as Record<string,string>;
  for(const [id,key] of entries){
   if(!key||key.type!=='public'||key.asymmetricKeyType!=='ed25519')continue;
   result[id]=key.export({type:'spki',format:'pem'}).toString();
  }
  return result;
 }

 async #insertRun(client:PoolClient,access:Access,report:StoredScenario,revision:number,lifecycleJson:string,verificationKeysJson:string):Promise<void>{
  await client.query("SELECT set_config('app.collective_id',$1,true)",[access.collective]);
  await client.query(`INSERT INTO scenario_runs(tenant_id,collective_id,run_id,provenance_revision,report,lifecycle_snapshots,verification_keys)
   VALUES($1,$2,$3,$4,$5,$6,$7)`,[access.tenant,access.collective,report.run_id,revision,report,lifecycleJson,verificationKeysJson]);
 }
}
