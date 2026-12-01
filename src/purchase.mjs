import {mkdir,readFile,writeFile,rename,open} from 'node:fs/promises';
import {join} from 'node:path';
import {createHash} from 'node:crypto';

const BASE='https://backend.telegraphprotocol.com';
const digest=value=>createHash('sha256').update(value).digest('hex');

// One local journal owns the total budget and serializes payment attempts
export class PurchaseJournal {
 constructor({directory,totalMicroUsdc,apiKey,fetchImpl=fetch}) {
  if(!Number.isSafeInteger(totalMicroUsdc)||totalMicroUsdc<1)throw Error('Explicit positive budget required');
  this.directory=directory;this.cap=totalMicroUsdc;this.key=apiKey;this.fetch=fetchImpl;
 }
 async locked(fn) {
  await mkdir(this.directory,{recursive:true,mode:0o700});
  const lock=await open(join(this.directory,'lock'),'wx',0o600);
  try {return await fn();}finally{await lock.close();const {unlink}=await import('node:fs/promises');await unlink(join(this.directory,'lock'));}
 }
 async read(){try{return JSON.parse(await readFile(join(this.directory,'operations.json'),'utf8'));}catch(e){if(e.code==='ENOENT')return {};throw e;}}
 async save(state){const file=join(this.directory,'operations.json');const handle=await open(file+'.tmp','w',0o600);try{await handle.writeFile(JSON.stringify(state,null,2));await handle.sync();}finally{await handle.close();}await rename(file+'.tmp',file);const dir=await open(this.directory,'r');try{await dir.sync();}finally{await dir.close();}}
 async perform({id,message,maxMicroUsdc}) {
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  if(['__proto__','constructor','prototype'].includes(id)||!/^[a-zA-Z0-9_-]{1,100}$/.test(id))throw Error('Invalid operation id');
  if(typeof message!=='string'||message.length<1||message.length>2000)throw Error('Public message must contain 1 to 2000 characters');
  if(!Number.isSafeInteger(maxMicroUsdc)||maxMicroUsdc<1)throw Error('Explicit request budget required');
  return this.locked(async()=>{
   const state=await this.read(),requestHash=digest(message);
   if(Object.hasOwn(state,id)) {
    if(state[id].requestHash!==requestHash||state[id].reserved!==maxMicroUsdc)throw Error('Idempotency conflict');
    return state[id];
   }
   const held=Object.values(state).reduce((sum,op)=>sum+op.reserved,0);
   if(held+maxMicroUsdc>this.cap)throw Error('Total budget exceeded');
   const op={id,requestHash,reserved:maxMicroUsdc,state:'unknown',created_at:new Date().toISOString()};
   state[id]=op;await this.save(state);
   try {
    const response=await this.fetch(BASE+'/agent/chat',{method:'POST',redirect:'error',headers:{authorization:`Bearer ${this.key}`,'content-type':'application/json'},body:JSON.stringify({message,stream:false,maxSpendUsd:maxMicroUsdc/1e6}),signal:AbortSignal.timeout(100000)});
    op.http_status=response.status;
    const body=await response.json();
    if(typeof body.jobId==='string'&&/^[a-zA-Z0-9-]+$/.test(body.jobId))op.jobId=body.jobId;
    if(response.ok){op.state=body.status==='running'?'running':'delivered';op.response=body;}
    else op.state='unknown';
   }catch {op.state='unknown';}
   await this.save(state);return structuredClone(op);
  });
 }
 async reconcile(id) {
  if(!this.key)throw Error('TELEGRAPH_API_KEY required');
  return this.locked(async()=>{
   const state=await this.read(),op=state[id];
   if(!op)throw Error('Unknown operation');
   if(!op.jobId||op.state==='delivered')return op;
   const response=await this.fetch(BASE+'/agent/jobs/'+encodeURIComponent(op.jobId),{redirect:'error',headers:{authorization:`Bearer ${this.key}`},signal:AbortSignal.timeout(20000)});
   if(!response.ok)throw Error('Job reconciliation failed');
   const body=await response.json();op.response=body;op.state=body.status==='running'?'running':'delivered';
   await this.save(state);return structuredClone(op);
  });
 }
}
