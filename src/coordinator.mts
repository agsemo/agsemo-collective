import {createHash,generateKeyPairSync,randomUUID,createPublicKey} from 'node:crypto';
import {constants} from 'node:fs';
import {open,rename,unlink,mkdir} from 'node:fs/promises';
import {dirname,resolve} from 'node:path';
import {checkInSeparateProcess} from './checker.mts';
import {CATEGORIES,createInventoryService,environmentFor,generateInventory,inventoryProcedureV2,registryFor,verifyV2Result,type ContractVersion, type RowV1, type RowV2} from './inventory-api.mts';
import {CollectiveMemory,capsuleDigest,signCapsule,verifyAttestation,verifyCapsule,type Access,type Attestation,type Capsule} from './memory.mts';
import {ProvenanceGraph,type EdgeRow,type NodeRow} from './provenance.mts';
import {assertProcedure,canonicalJson,executeProcedure,inventoryProcedure,verifyInventoryResult,type Json,type Procedure,type Registry} from './runtime.mts';
import {CoordinatorDiagnosticError,newTaskId,type DiagnosticStage} from './coordinator-diagnostics.mts';

const MAX_RECORDS=1000,MAX_PAGE_SIZE=100,MAX_ARTIFACTS=64,MAX_TASKS=10000,MAX_STATE_BYTES=16*1024*1024;
export type AcquisitionOrigin='reference-template'|'operator-supplied'|'injected-acquisition';
export interface CoordinatorTask {seed:string|number;records:number;pageSize:number;category:string;version:ContractVersion;reuseCapsuleDigest?:string}
export interface AcquisitionRequest {contractVersion:ContractVersion;contractDigest:string;maximumRecords:number}
export interface PurchaseProvenanceReference {readonly purchaseEvidenceSha256:string;readonly autonomousReportSha256:string;readonly operationId:string;readonly jobId:string;readonly requestSha256:string;readonly answerSha256:string;readonly reportedCostUsd:number|null;readonly settlement:'unverified'}
export interface AcquisitionResult {procedure:Procedure;origin:AcquisitionOrigin;purchaseCalls?:number|null;purchaseProvenance?:PurchaseProvenanceReference|null}
export interface StoredCoordinatorArtifact {
 contractVersion:ContractVersion;contractDigest:string;procedure:Procedure;procedureDigest:string;origin:AcquisitionOrigin;acquisitionPurchaseCalls:number|null;purchaseProvenance:PurchaseProvenanceReference|null;revoked?:boolean;revocationReason?:string;
 capsule:Capsule;capsuleDigest:string;attestation:Attestation;authorPublicKey:string;checkerPublicKey:string;
 verification:{passed:true;expectedCount:number;actualCount:number;resultDigest:string;checkerResultDigest:string;oracle:'verifyInventoryResult'|'verifyV2Result';checkerView:'native-v1'|'v2-normalized-to-v1'};nodes:NodeRow[];edges:EdgeRow[];
}
export interface StoredCoordinatorTask {taskId:string;contractVersion:ContractVersion;contractDigest:string;seed:string|number;records:number;pageSize:number;category:string;status:'verified'|'reused'|'refused'|'failed';procedureDigest?:string;capsuleDigest?:string;inputDigest:string;outputDigest?:string;actualCount:number;connectorCalls:number;acquisitionCalls:0|1;purchaseCalls:number|null;purchaseProvenance:PurchaseProvenanceReference|null;failureCode?:'acquisition_failed'|'procedure_invalid'|'runtime_failed'|'oracle_failed'|'checker_failed'|'admission_failed';reason?:string}
export interface CoordinatorSnapshot {revision:number;access:Access;artifacts:StoredCoordinatorArtifact[];tasks:StoredCoordinatorTask[]}
export interface CoordinatorStore {
 load(access:Access):Promise<CoordinatorSnapshot>;
 save(access:Access,expectedRevision:number,snapshot:Omit<CoordinatorSnapshot,'revision'>):Promise<number>;
}
export interface CoordinatorTaskResult extends Omit<StoredCoordinatorTask,'records'> {records:RowV1[]|RowV2[];origin?:AcquisitionOrigin;revision:number}
export type ProcedureAcquirer=(request:AcquisitionRequest)=>Promise<AcquisitionResult>;
export type ArtifactAdmitter=(args:{procedure:Procedure;origin:AcquisitionOrigin;acquisitionPurchaseCalls:number|null;purchaseProvenance:PurchaseProvenanceReference|null;validityMs:number;version:ContractVersion;contractDigest:string;access:Access;source:RowV1[];result:unknown;rawResult:unknown;category:string;expectedCount:number;actualCount:number})=>Promise<StoredCoordinatorArtifact>;

function validAccess(access:unknown):asserts access is Access{
 if(!access||typeof access!=='object'||typeof (access as Access).tenant!=='string'||!(access as Access).tenant.trim()||typeof (access as Access).collective!=='string'||!(access as Access).collective.trim())throw Error('Authenticated tenant and collective required');
}
function validTask(task:unknown):asserts task is CoordinatorTask{
 if(!task||typeof task!=='object'||Array.isArray(task))throw Error('Invalid coordinator task');
 const value=task as Record<string,unknown>;
 if(Object.keys(value).some(key=>!['seed','records','pageSize','category','version','reuseCapsuleDigest'].includes(key)))throw Error('Invalid coordinator task');
 if(typeof value.seed==='string'?(value.seed.length<1||value.seed.length>128):typeof value.seed!=='number'||!Number.isSafeInteger(value.seed))throw Error('Invalid seed');
 if(!Number.isSafeInteger(value.records)||Number(value.records)<1||Number(value.records)>MAX_RECORDS)throw Error('Invalid record count');
 if(!Number.isSafeInteger(value.pageSize)||Number(value.pageSize)<1||Number(value.pageSize)>MAX_PAGE_SIZE)throw Error('Invalid page size');
 if(typeof value.category!=='string'||!(CATEGORIES as readonly string[]).includes(value.category))throw Error('Invalid inventory category');
 if(value.version!=='v1'&&value.version!=='v2')throw Error('Unsupported inventory contract version');
 if(value.reuseCapsuleDigest!==undefined&&(typeof value.reuseCapsuleDigest!=='string'||!/^[a-f0-9]{64}$/.test(value.reuseCapsuleDigest)))throw Error('Invalid capsule digest');
}
function sha(value:unknown):string{return createHash('sha256').update(canonicalJson(value as Json)).digest('hex');}
function allowedOperations(version:ContractVersion):ReadonlySet<string>{return new Set(version==='v1'?['inventory.list','inventory.filter']:['inventory.page','inventory.filter_kind']);}
function procedureOperations(procedure:Procedure):string[]{
 const found:string[]=[];const walk=(steps:Procedure['steps'])=>{for(const step of steps){if(step.op==='call'&&step.operation_id)found.push(step.operation_id);if(step.op==='repeat_until'&&step.steps)walk(step.steps);}};walk(procedure.steps);return found;
}
function contractMatches(procedure:Procedure,version:ContractVersion):boolean{return procedureOperations(procedure).every(id=>allowedOperations(version).has(id));}
function validateOrigin(value:unknown):asserts value is AcquisitionOrigin{
 if(value!=='reference-template'&&value!=='operator-supplied'&&value!=='injected-acquisition')throw Error('Invalid procedure origin');
}
function purchaseEvidence(acquisition:AcquisitionResult):number|null{
 if(acquisition.origin!=='injected-acquisition'){
  if(acquisition.purchaseCalls!==undefined&&acquisition.purchaseCalls!==0)throw Error('Non-payment acquisition cannot report purchase calls');
  return 0;
 }
 if(acquisition.purchaseCalls===undefined||acquisition.purchaseCalls===null)return null;
 if(!Number.isSafeInteger(acquisition.purchaseCalls)||acquisition.purchaseCalls<0||acquisition.purchaseCalls>100)throw Error('Invalid purchase call evidence');
 return acquisition.purchaseCalls;
}
function purchaseProvenance(value:unknown,origin:AcquisitionOrigin):PurchaseProvenanceReference|null{
 if(value===undefined||value===null)return null;
 if(origin!=='operator-supplied'&&origin!=='injected-acquisition')throw Error('Purchase provenance requires an operator-supplied or injected acquisition');
 if(!value||typeof value!=='object'||Array.isArray(value))throw Error('Invalid purchase provenance reference');
 const candidate=value as Record<string,unknown>,hashes=['purchaseEvidenceSha256','autonomousReportSha256','requestSha256','answerSha256'],ids=['operationId','jobId'];
 if(Object.keys(candidate).some(key=>!['purchaseEvidenceSha256','autonomousReportSha256','operationId','jobId','requestSha256','answerSha256','reportedCostUsd','settlement'].includes(key))||hashes.some(key=>typeof candidate[key]!=='string'||!/^[a-f0-9]{64}$/.test(candidate[key] as string))||ids.some(key=>typeof candidate[key]!=='string'||!(candidate[key] as string).trim()||(candidate[key] as string).length>128)||!(candidate.reportedCostUsd===null||(typeof candidate.reportedCostUsd==='number'&&Number.isFinite(candidate.reportedCostUsd)&&candidate.reportedCostUsd>=0&&candidate.reportedCostUsd<=100))||candidate.settlement!=='unverified')throw Error('Invalid purchase provenance reference');
 return Object.freeze({...candidate}) as unknown as PurchaseProvenanceReference;
}

export class CoordinatorPersistenceError extends CoordinatorDiagnosticError {
 readonly commitState:'not_committed'|'unknown';
 constructor(message:string,commitState:'not_committed'|'unknown',options?:ErrorOptions,context:{taskId?:string;taskInputSha256?:string|null;stage?:DiagnosticStage;failureStage?:DiagnosticStage|null}={}){super({taskId:context.taskId,taskInputSha256:context.taskInputSha256,stage:context.stage??'state_save',failureStage:context.failureStage??null,diagnosticPersistenceStage:'state_save',commitState,errorCode:'persistence_failed'},options,message);this.name='CoordinatorPersistenceError';this.commitState=commitState;}
}
async function saveSnapshot(store:CoordinatorStore,access:Access,revision:number,snapshot:Omit<CoordinatorSnapshot,'revision'>,context:{taskId?:string;taskInputSha256?:string|null;failureStage?:DiagnosticStage|null}={}):Promise<number>{
 try{return await store.save(access,revision,snapshot);}
 catch(error){if(error instanceof CoordinatorPersistenceError)throw new CoordinatorPersistenceError('Coordinator state save failed',error.commitState,{cause:error},{...context,stage:'state_save'});throw new CoordinatorPersistenceError(`Coordinator state save failed; committed result status is unknown: ${String(error instanceof Error?error.message:error).slice(0,200)}`,'unknown',{cause:error},{...context,stage:'state_save'});}
}
function verifyOutput(version:ContractVersion,records:unknown,source:RowV1[],category:string){
 if(version==='v1'){
  const verification=verifyInventoryResult({result:{category,records},sourceItems:source,category});
  return {verification,checkerResult:{category,records}};
 }
 const verification=verifyV2Result({result:{kind:category,records},sourceItems:source,kind:category});
 const checkerResult={category,records:Array.isArray(records)?records.map((row)=>row&&typeof row==='object'?{id:(row as RowV2).id,category:(row as RowV2).kind,value:(row as RowV2).amount}:row):records};
 return {verification,checkerResult};
}
function verifyStoredArtifact(artifact:StoredCoordinatorArtifact,access:Access):{keys:Map<string,ReturnType<typeof createPublicKey>>;checkerKeys:Map<string,ReturnType<typeof createPublicKey>>}{
 if(artifact.capsule.scope.tenant!==access.tenant||artifact.capsule.scope.collective!==access.collective)throw Error('Stored artifact scope mismatch');
 if(artifact.contractVersion!==artifact.capsule.environment.contract_version||artifact.contractDigest!==artifact.capsule.environment.contract_digest||artifact.capsuleDigest!==capsuleDigest(artifact.capsule)||artifact.procedureDigest!==sha(artifact.procedure)||sha(artifact.capsule.procedure)!==artifact.procedureDigest)throw Error('Stored artifact digest mismatch');
 const keys=new Map([[artifact.capsule.integrity.key_id,createPublicKey(artifact.authorPublicKey)]]),checkerKeys=new Map([[artifact.attestation.checker_id,createPublicKey(artifact.checkerPublicKey)]]);
 if(!verifyCapsule(artifact.capsule,keys)||!verifyAttestation(artifact.capsule,artifact.attestation,checkerKeys,'synthetic'))throw Error('Stored artifact signature invalid');
 if([...keys.values()][0]!.export({type:'spki',format:'der'}).equals([...checkerKeys.values()][0]!.export({type:'spki',format:'der'})))throw Error('Author cannot attest its own capsule');
 return {keys,checkerKeys};
}
function memoryFor(artifact:StoredCoordinatorArtifact,access:Access):CollectiveMemory{
 const {keys,checkerKeys}=verifyStoredArtifact(artifact,access);
 if(artifact.revoked)throw Error('Stored artifact revoked');
 if(!Number.isFinite(Date.parse(artifact.capsule.validity.expires_at))||Date.parse(artifact.capsule.validity.expires_at)<=Date.now())throw Error('Stored artifact expired');
 const memory=new CollectiveMemory({keys,checkerKeys,mode:'synthetic'});memory.publish(artifact.capsule,artifact.attestation);return memory;
}
function validateSnapshot(snapshot:CoordinatorSnapshot,access:Access):CoordinatorSnapshot{
 if(!snapshot||!Number.isSafeInteger(snapshot.revision)||snapshot.revision<0||!snapshot.access||snapshot.access.tenant!==access.tenant||snapshot.access.collective!==access.collective||!Array.isArray(snapshot.artifacts)||snapshot.artifacts.length>MAX_ARTIFACTS||!Array.isArray(snapshot.tasks)||snapshot.tasks.length>MAX_TASKS)throw Error('Invalid coordinator state or operator scope mismatch');
 const contracts=new Set<string>(),capsules=new Set<string>();
 for(const artifact of snapshot.artifacts){
  if(!artifact||typeof artifact!=='object')throw Error('Invalid coordinator artifact');
  validateOrigin(artifact.origin);
  if(contracts.has(artifact.contractDigest)||capsules.has(artifact.capsuleDigest))throw Error('Duplicate coordinator artifact');
  contracts.add(artifact.contractDigest);capsules.add(artifact.capsuleDigest);
  if(artifact.verification?.passed!==true||!Number.isSafeInteger(artifact.verification.expectedCount)||!Number.isSafeInteger(artifact.verification.actualCount)||!/^[a-f0-9]{64}$/.test(artifact.verification.resultDigest)||!/^[a-f0-9]{64}$/.test(artifact.verification.checkerResultDigest)||(artifact.revoked!==undefined&&typeof artifact.revoked!=='boolean')||(artifact.acquisitionPurchaseCalls!==null&&(!Number.isSafeInteger(artifact.acquisitionPurchaseCalls)||artifact.acquisitionPurchaseCalls<0||artifact.acquisitionPurchaseCalls>100))||(artifact.origin!=='injected-acquisition'&&artifact.acquisitionPurchaseCalls!==0))throw Error('Invalid stored procedure verification');
  artifact.purchaseProvenance=purchaseProvenance(artifact.purchaseProvenance,artifact.origin);
  validateOrigin(artifact.origin);verifyStoredArtifact(artifact,access);ProvenanceGraph.fromEdgeRows(access.tenant,artifact.edges,artifact.nodes);
 }
 for(const task of snapshot.tasks){
  if(!task||typeof task.taskId!=='string'||!task.taskId||(task.contractVersion!=='v1'&&task.contractVersion!=='v2')||!['verified','reused','refused','failed'].includes(task.status)||(task.acquisitionCalls!==0&&task.acquisitionCalls!==1)||(task.purchaseCalls!==null&&(!Number.isSafeInteger(task.purchaseCalls)||task.purchaseCalls<0||task.purchaseCalls>100))||!Number.isSafeInteger(task.connectorCalls)||task.connectorCalls<0||!Number.isSafeInteger(task.actualCount)||task.actualCount<0)throw Error('Invalid stored coordinator task');
  task.purchaseProvenance=purchaseProvenance(task.purchaseProvenance,'operator-supplied');
 }
 return snapshot;
}

/** Local, single-operator JSON store. CAS plus an exclusive lock prevents lost updates. */
export class AtomicFileCoordinatorStore implements CoordinatorStore{
 private readonly path:string;
 constructor(path:string){if(typeof path!=='string'||!path.trim())throw Error('Coordinator state path required');this.path=resolve(path);}
 async load(access:Access):Promise<CoordinatorSnapshot>{validAccess(access);return this.#read(access);}
 async save(access:Access,expectedRevision:number,snapshot:Omit<CoordinatorSnapshot,'revision'>):Promise<number>{
  validAccess(access);if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0)throw Error('Invalid coordinator revision');
  if(snapshot.access.tenant!==access.tenant||snapshot.access.collective!==access.collective||!Array.isArray(snapshot.artifacts)||snapshot.artifacts.length>MAX_ARTIFACTS||!Array.isArray(snapshot.tasks)||snapshot.tasks.length>MAX_TASKS)throw Error('Coordinator state scope or size mismatch');
  const lockPath=`${this.path}.lock`;let lock;
  try{await mkdir(dirname(this.path),{recursive:true,mode:0o700});lock=await open(lockPath,'wx',0o600);}catch(error){if((error as NodeJS.ErrnoException).code==='EEXIST')throw Error('Coordinator state is locked by another writer');throw error;}
  let temporary:string|undefined,renamed=false;
  try{
   const current=await this.#read(access);if(current.revision!==expectedRevision)throw Error('Stale coordinator revision');
   const next:CoordinatorSnapshot={...structuredClone(snapshot),revision:expectedRevision+1};const json=JSON.stringify(next);
   if(Buffer.byteLength(json)>MAX_STATE_BYTES)throw Error('Coordinator state exceeds 16 MiB');
   temporary=`${this.path}.tmp-${process.pid}-${randomUUID()}`;const file=await open(temporary,'wx',0o600);
   try{await file.writeFile(json,'utf8');await file.sync();}finally{await file.close();}
   await rename(temporary,this.path);temporary=undefined;renamed=true;
   const directory=await open(dirname(this.path),'r');try{await directory.sync();}finally{await directory.close();}
   return next.revision;
  }catch(error){
   if(error instanceof CoordinatorPersistenceError)throw error;
   throw new CoordinatorPersistenceError(`Coordinator state save failed (${renamed?'commit status unknown':'not committed'}): ${String(error instanceof Error?error.message:error).slice(0,200)}`,renamed?'unknown':'not_committed',{cause:error});
  }finally{
   if(temporary)await unlink(temporary).catch(()=>undefined);
   await lock.close();await unlink(lockPath).catch(()=>undefined);
  }
 }
 async #read(access:Access):Promise<CoordinatorSnapshot>{
  let file;try{file=await open(this.path,constants.O_RDONLY|constants.O_NOFOLLOW);}catch(error){if((error as NodeJS.ErrnoException).code==='ENOENT')return {revision:0,access:structuredClone(access),artifacts:[],tasks:[]};throw error;}
  try{
   const stat=await file.stat();if(!stat.isFile()||stat.size>MAX_STATE_BYTES)throw Error('Invalid coordinator state file');
   if((stat.mode&0o077)!==0)await file.chmod(0o600);
   const value=JSON.parse(await file.readFile('utf8')) as CoordinatorSnapshot;
   return validateSnapshot(value,access);
  }finally{await file.close();}
 }
}

export class SyntheticInventoryCoordinator{
 private readonly access:Access;private readonly store:CoordinatorStore;private readonly acquire:ProcedureAcquirer;private readonly validityMs:number;private readonly clock:()=>number;private readonly admitArtifact?:ArtifactAdmitter;
 constructor(options:{access:Access;store:CoordinatorStore;acquireProcedure?:ProcedureAcquirer;validityMs?:number;clock?:()=>number;admitArtifact?:ArtifactAdmitter}){
  validAccess(options?.access);if(!options.store||typeof options.store.load!=='function'||typeof options.store.save!=='function')throw Error('Coordinator store required');
  this.access=structuredClone(options.access);this.store=options.store;this.validityMs=options.validityMs??365*24*60*60*1000;
  if(!Number.isSafeInteger(this.validityMs)||this.validityMs<1||this.validityMs>365*24*60*60*1000)throw Error('Invalid artifact validity');
  if(options.clock!==undefined&&typeof options.clock!=='function')throw Error('Invalid coordinator clock');this.clock=options.clock??Date.now;
  if(options.admitArtifact!==undefined&&typeof options.admitArtifact!=='function')throw Error('Invalid artifact admission hook');this.admitArtifact=options.admitArtifact;
  this.acquire=options.acquireProcedure??(async request=>({origin:'reference-template',purchaseCalls:0,procedure:request.contractVersion==='v1'?inventoryProcedure(MAX_RECORDS+1):inventoryProcedureV2(MAX_RECORDS+1)}));
 }
 async revoke(capsuleDigestValue:string,reason:string):Promise<boolean>{
  if(!/^[a-f0-9]{64}$/.test(capsuleDigestValue)||typeof reason!=='string'||!reason.trim()||reason.length>300)throw Error('Invalid coordinator revocation');
  const snapshot=validateSnapshot(await this.store.load(this.access),this.access),artifact=snapshot.artifacts.find(item=>item.capsuleDigest===capsuleDigestValue);
  if(!artifact||artifact.revoked)return false;artifact.revoked=true;artifact.revocationReason=reason;
  await saveSnapshot(this.store,this.access,snapshot.revision,{access:this.access,artifacts:snapshot.artifacts,tasks:snapshot.tasks});return true;
 }
 async run(task:CoordinatorTask,diagnosticTaskId=newTaskId(),taskInputSha256?:string):Promise<CoordinatorTaskResult>{
  const taskId=diagnosticTaskId;
  let stage:DiagnosticStage='task_validation';
  try{return await this.#run(task,taskId,taskInputSha256??null,(next)=>{stage=next;});}
  catch(error){if(error instanceof CoordinatorDiagnosticError)throw error;throw new CoordinatorDiagnosticError({taskId,taskInputSha256:taskInputSha256??null,stage,errorCode:String(stage)==='state_load'?'state_unavailable':String(stage)==='task_validation'?'invalid_input':'execution_failed'},{cause:error},error instanceof Error?error.message:'Coordinator operation failed');}
 }
 async #run(task:CoordinatorTask,taskId:string,taskInputSha256:string|null,onStage:(stage:DiagnosticStage)=>void):Promise<CoordinatorTaskResult>{
  validTask(task);const inputDigest=sha({seed:task.seed,records:task.records,pageSize:task.pageSize,category:task.category,version:task.version});
  onStage('state_load');const env=environmentFor(task.version),snapshot=validateSnapshot(await this.store.load(this.access),this.access);onStage('coordinator');
  if(snapshot.tasks.length>=MAX_TASKS)throw Error('Coordinator task history is full');
  let artifact:StoredCoordinatorArtifact|undefined;
  if(task.reuseCapsuleDigest){artifact=snapshot.artifacts.find(item=>item.capsuleDigest===task.reuseCapsuleDigest);if(!artifact)return this.#refusal(task,snapshot,inputDigest,env.contract_digest,'requested-artifact-not-found',undefined,0,0,taskId,taskInputSha256);if(artifact.contractVersion!==task.version||artifact.contractDigest!==env.contract_digest)return this.#refusal(task,snapshot,inputDigest,env.contract_digest,'incompatible-contract',undefined,0,0,taskId,taskInputSha256);}
  else artifact=snapshot.artifacts.find(item=>item.contractDigest===env.contract_digest);
  const wasReuse=Boolean(artifact);
  if(artifact?.revoked)return this.#refusal(task,snapshot,inputDigest,env.contract_digest,'artifact-revoked',artifact.procedureDigest,0,0,taskId,taskInputSha256);
  if(artifact&&(!Number.isFinite(Date.parse(artifact.capsule.validity.expires_at))||Date.parse(artifact.capsule.validity.expires_at)<=this.clock()))return this.#refusal(task,snapshot,inputDigest,env.contract_digest,'artifact-expired',artifact.procedureDigest,0,0,taskId,taskInputSha256);
  if(!artifact&&snapshot.artifacts.length>=MAX_ARTIFACTS)throw Error('Coordinator artifact limit reached');
  let acquisitionCalls:0|1=0,acquisition:AcquisitionResult|undefined,purchaseCalls:number|null=0,provenance:PurchaseProvenanceReference|null=artifact?.purchaseProvenance??null;
  if(!artifact){
   acquisitionCalls=1;
   try{onStage('acquisition');acquisition=await this.acquire({contractVersion:task.version,contractDigest:env.contract_digest,maximumRecords:MAX_RECORDS});validateOrigin(acquisition?.origin);purchaseCalls=purchaseEvidence(acquisition);provenance=purchaseProvenance(acquisition.purchaseProvenance,acquisition.origin);}
   catch(error){return this.#failed(task,snapshot,inputDigest,env.contract_digest,undefined,0,acquisitionCalls,null,`acquisition-failed: ${String(error instanceof Error?error.message:error).slice(0,200)}`,null,0,taskId,taskInputSha256);}
  }
  const procedure=artifact?.procedure??acquisition?.procedure;if(!procedure)return this.#failed(task,snapshot,inputDigest,env.contract_digest,undefined,0,acquisitionCalls,purchaseCalls,'acquisition-failed: procedure missing',null,0,taskId,taskInputSha256);
  validateOrigin(acquisition?.origin??artifact?.origin);
  try{onStage('procedure_validation');assertProcedure(procedure);if(Buffer.byteLength(JSON.stringify(procedure))>256*1024)throw Error('Procedure exceeds 256 KiB');}
  catch(error){return this.#failed(task,snapshot,inputDigest,env.contract_digest,undefined,0,acquisitionCalls,purchaseCalls,`procedure-invalid: ${String(error instanceof Error?error.message:error).slice(0,200)}`,null,0,taskId,taskInputSha256);}
  if(!contractMatches(procedure,task.version))return this.#refusal(task,snapshot,inputDigest,env.contract_digest,'incompatible-procedure-contract',sha(procedure),acquisitionCalls,purchaseCalls,taskId,taskInputSha256);
  if(artifact)memoryFor(artifact,this.access);
  const source=generateInventory({seed:task.seed,count:task.records}),service=createInventoryService({version:task.version,items:source,pageSize:task.pageSize});
  let connectorCalls=0;const underlying=registryFor(service),counted:Registry=Object.fromEntries(Object.entries(underlying).map(([id,operation])=>[id,async params=>{connectorCalls++;return operation(params);} ]));
  let execution:Awaited<ReturnType<typeof executeProcedure>>;
  try{onStage('runtime');execution=await executeProcedure({capsule:procedure,input:task.version==='v1'?{category:task.category}:{kind:task.category},registry:counted,limits:{maxToolCalls:MAX_RECORDS+3,maxSteps:MAX_RECORDS*6+100,maxItems:MAX_RECORDS,maxBytes:4*1024*1024,maxDepth:8}});}
  catch(error){return this.#failed(task,snapshot,inputDigest,env.contract_digest,sha(procedure),connectorCalls,acquisitionCalls,purchaseCalls,`runtime-failed: ${String(error instanceof Error?error.message:error).slice(0,200)}`,null,0,taskId,taskInputSha256);}
  let output:ReturnType<typeof verifyOutput>;
  try{onStage('checker');output=verifyOutput(task.version,execution.result,source,task.category);}
  catch(error){return this.#failed(task,snapshot,inputDigest,env.contract_digest,sha(procedure),connectorCalls,acquisitionCalls,purchaseCalls,`oracle-failed: ${String(error instanceof Error?error.message:error).slice(0,200)}`,provenance,Array.isArray(execution.result)?execution.result.length:0,taskId,taskInputSha256);}
  const verification=output.verification;
  if(!verification.passed)return this.#failed(task,snapshot,inputDigest,env.contract_digest,sha(procedure),connectorCalls,acquisitionCalls,purchaseCalls,`checker-failed: ${verification.reason??'oracle-verification-failed'}`,provenance,verification.actualCount??0,taskId,taskInputSha256);
  if(!artifact){
   try{onStage('admission');const args={procedure,origin:acquisition!.origin,acquisitionPurchaseCalls:purchaseCalls,purchaseProvenance:provenance,validityMs:this.validityMs,version:task.version,contractDigest:env.contract_digest,access:this.access,source,result:output.checkerResult,rawResult:execution.result,category:task.category,expectedCount:verification.expectedCount??0,actualCount:verification.actualCount??0};artifact=this.admitArtifact?await this.admitArtifact(args):await this.#admit(args);}
   catch(error){return this.#failed(task,snapshot,inputDigest,env.contract_digest,sha(procedure),connectorCalls,acquisitionCalls,purchaseCalls,`admission-failed: ${String(error instanceof Error?error.message:error).slice(0,200)}`,provenance,verification.actualCount??0,taskId,taskInputSha256);}
   snapshot.artifacts.push(artifact);
  }
  if(!wasReuse)memoryFor(artifact,this.access);
  const graph=ProvenanceGraph.fromEdgeRows(this.access.tenant,artifact.edges,artifact.nodes);
  const traceId=`trace:${taskId}`,outcomeId=`outcome:${taskId}`;
  const sourceId=`source:inventory-contract-${env.contract_digest}`;
  if(!artifact.nodes.some(node=>node.node_id===sourceId))graph.addNode({id:sourceId,kind:'source',operator:'single-operator',taskFamily:'synthetic-inventory'});
  graph.addNode({id:traceId,kind:'trace',operator:'single-operator',taskFamily:'synthetic-inventory'});
  graph.addEdge({kind:'derived_from',from:traceId,to:sourceId});
  graph.addNode({id:outcomeId,kind:'outcome',operator:'single-operator',model:'none',taskFamily:'synthetic-inventory',inputDigest,result:'positive'});
  graph.addEdge({kind:'supports',from:outcomeId,to:{capsuleId:artifact.capsule.capsule_id,version:artifact.capsule.version}});
  graph.addEdge({kind:'derived_from',from:outcomeId,to:traceId});
  artifact.nodes=graph.toNodeRows();artifact.edges=graph.toEdgeRows();
  const records=execution.result as RowV1[]|RowV2[],outputDigest=sha(records);
  const completed:StoredCoordinatorTask={taskId,contractVersion:task.version,contractDigest:env.contract_digest,seed:task.seed,records:task.records,pageSize:task.pageSize,category:task.category,status:wasReuse?'reused':'verified',procedureDigest:artifact.procedureDigest,capsuleDigest:artifact.capsuleDigest,inputDigest,outputDigest,actualCount:verification.actualCount??0,connectorCalls,acquisitionCalls,purchaseCalls,purchaseProvenance:artifact.purchaseProvenance};
  snapshot.tasks.push(completed);const revision=await saveSnapshot(this.store,this.access,snapshot.revision,{access:this.access,artifacts:snapshot.artifacts,tasks:snapshot.tasks},{taskId,taskInputSha256});
  return {...completed,records:structuredClone(records),origin:artifact.origin,revision};
 }
 async #admit(args:{procedure:Procedure;origin:AcquisitionOrigin;acquisitionPurchaseCalls:number|null;purchaseProvenance:PurchaseProvenanceReference|null;validityMs:number;version:ContractVersion;contractDigest:string;access:Access;source:RowV1[];result:unknown;rawResult:unknown;category:string;expectedCount:number;actualCount:number}):Promise<StoredCoordinatorArtifact>{
  const {publicKey:authorPublicKey,privateKey:authorPrivateKey}=generateKeyPairSync('ed25519'),environment=environmentFor(args.version),capsuleId=randomUUID();
  const graph=new ProvenanceGraph(args.access.tenant),sourceId=`source:inventory-contract-${args.contractDigest}`,traceId=`trace:acquisition-${randomUUID()}`;
  graph.addNode({id:sourceId,kind:'source',operator:'single-operator',taskFamily:'synthetic-inventory'});
  graph.addNode({id:traceId,kind:'trace',operator:'single-operator',taskFamily:'synthetic-inventory'});
  graph.addEdge({kind:'derived_from',from:traceId,to:sourceId});
  const capsule=signCapsule({capsule_id:capsuleId,version:1,kind:'procedure',scope:{tenant:args.access.tenant,collective:args.access.collective},environment:{...environment},applicability:{domain:'inventory',read_write_class:'read-only',required_conditions:[],forbidden_conditions:[]},validity:{expires_at:new Date(this.clock()+args.validityMs).toISOString()},procedure:args.procedure,provenance_roots:[sourceId],rights:{sharing:'collective',license:'operator-generated synthetic procedure',permitted_uses:['execute','verify'],holder:'single operator'}} as Omit<Capsule,'integrity'>,authorPrivateKey,'coordinator-author');
  const checked=await checkInSeparateProcess({capsule,result:args.result,sourceItems:args.source,category:args.category});
  if(!checked.attestation||!checked.publicKey||!checked.verification.passed)throw Error('Separate-process source oracle verification failed');
  const checkerPublicKey=checked.publicKey;
  const memory=new CollectiveMemory({keys:new Map([['coordinator-author',authorPublicKey]]),checkerKeys:new Map([[checked.attestation.checker_id,checkerPublicKey]]),mode:'synthetic'});memory.publish(capsule,checked.attestation);
  graph.addNode({kind:'capsule',capsuleId,version:1,operator:'single-operator',taskFamily:'synthetic-inventory',environment:{domain:'inventory',contract_version:args.version,contract_digest:args.contractDigest},applicability:{domain:'inventory',read_write_class:'read-only'},validity:{expires_at:capsule.validity.expires_at}});
  graph.addEdge({kind:'derived_from',from:{capsuleId,version:1},to:traceId});
  return {contractVersion:args.version,contractDigest:args.contractDigest,procedure:args.procedure,procedureDigest:sha(args.procedure),origin:args.origin,acquisitionPurchaseCalls:args.acquisitionPurchaseCalls,purchaseProvenance:args.purchaseProvenance,capsule,capsuleDigest:capsuleDigest(capsule),attestation:checked.attestation,authorPublicKey:authorPublicKey.export({type:'spki',format:'pem'}).toString(),checkerPublicKey:checkerPublicKey.export({type:'spki',format:'pem'}).toString(),verification:{passed:true,expectedCount:args.expectedCount,actualCount:args.actualCount,resultDigest:sha(args.rawResult),checkerResultDigest:sha(args.result),oracle:args.version==='v1'?'verifyInventoryResult':'verifyV2Result',checkerView:args.version==='v1'?'native-v1':'v2-normalized-to-v1'},nodes:graph.toNodeRows(),edges:graph.toEdgeRows()};
 }
 async #refusal(task:CoordinatorTask,snapshot:CoordinatorSnapshot,inputDigest:string,digest:string,reason:string,procedureDigest?:string,acquisitionCalls:0|1=0,purchaseCalls:number|null=0,taskId:string=randomUUID(),taskInputSha256:string|null=null):Promise<CoordinatorTaskResult>{
  const artifact=snapshot.artifacts.find(item=>item.capsuleDigest===task.reuseCapsuleDigest)||snapshot.artifacts.find(item=>item.contractDigest===digest);
  const refused:StoredCoordinatorTask={taskId,contractVersion:task.version,contractDigest:digest,seed:task.seed,records:task.records,pageSize:task.pageSize,category:task.category,status:'refused',inputDigest,actualCount:0,connectorCalls:0,acquisitionCalls,purchaseCalls,purchaseProvenance:artifact?.purchaseProvenance??null,reason,...(procedureDigest?{procedureDigest}:{})};
  snapshot.tasks.push(refused);const revision=await saveSnapshot(this.store,this.access,snapshot.revision,{access:this.access,artifacts:snapshot.artifacts,tasks:snapshot.tasks},{taskId,taskInputSha256,failureStage:'refusal'});return {...refused,records:[],revision};
 }
 async #failed(task:CoordinatorTask,snapshot:CoordinatorSnapshot,inputDigest:string,digest:string,procedureDigest:string|undefined,connectorCalls:number,acquisitionCalls:0|1,purchaseCalls:number|null,reason:string,provenance:PurchaseProvenanceReference|null=null,actualCount=0,taskId:string=randomUUID(),taskInputSha256:string|null=null):Promise<CoordinatorTaskResult>{
  reason=reason.slice(0,256);
  const failureCode=reason.startsWith('acquisition-failed:')?'acquisition_failed':reason.startsWith('procedure-invalid:')?'procedure_invalid':reason.startsWith('runtime-failed:')?'runtime_failed':reason.startsWith('oracle-failed:')?'oracle_failed':reason.startsWith('admission-failed:')?'admission_failed':'checker_failed';
  const failed:StoredCoordinatorTask={taskId,contractVersion:task.version,contractDigest:digest,seed:task.seed,records:task.records,pageSize:task.pageSize,category:task.category,status:'failed',inputDigest,procedureDigest,actualCount,connectorCalls,acquisitionCalls,purchaseCalls,purchaseProvenance:provenance,failureCode,reason};
  snapshot.tasks.push(failed);const failureStage:DiagnosticStage=failureCode==='admission_failed'?'admission':failureCode==='checker_failed'||failureCode==='oracle_failed'?'checker':failureCode==='runtime_failed'?'runtime':failureCode==='procedure_invalid'?'procedure_validation':'acquisition';const revision=await saveSnapshot(this.store,this.access,snapshot.revision,{access:this.access,artifacts:snapshot.artifacts,tasks:snapshot.tasks},{taskId,taskInputSha256,failureStage});return {...failed,records:[],revision};
 }
}
