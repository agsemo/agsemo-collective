import {Pool} from 'pg';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {identityResolver,parseCredentials} from '../src/identity.mts';
import {DurableTaskService} from '../src/durable-tasks.mts';
import {runDemo} from '../src/demo.mts';
import {MemoryStorage} from '../src/storage.mts';

async function main():Promise<void>{
 const configPath=process.env.AUTH_CONFIG_PATH,databaseUrl=process.env.DATABASE_URL;
 if(!configPath||!databaseUrl)throw Error('AUTH_CONFIG_PATH and DATABASE_URL are required');
 const credentials=parseCredentials(JSON.parse(await readFile(configPath,'utf8')));
 identityResolver(credentials); // Apply the server's full credential validation rules.
 // Worker grants come from server-owned AUTH_CONFIG_PATH, never from task payloads.
 const principals=[...new Map(credentials.filter(c=>c.principal.scopes.includes('tasks:write')).map(c=>[`${c.principal.tenant}\0${c.principal.collective}\0${c.principal.agent}`,c.principal])).values()];
 if(!principals.length)throw Error('No tasks:write principals configured for worker');
 const pollMs=Number(process.env.TASK_WORKER_POLL_MS??1000),leaseSeconds=Number(process.env.TASK_WORKER_LEASE_SECONDS??30),maxAttempts=Number(process.env.TASK_WORKER_MAX_ATTEMPTS??3);
 if(!Number.isSafeInteger(pollMs)||pollMs<50||pollMs>60000)throw Error('Invalid TASK_WORKER_POLL_MS');
 const pool=new Pool({connectionString:databaseUrl}),storage=new MemoryStorage(pool);
 const service=new DurableTaskService(storage,principal=>runDemo({storage,access:{tenant:principal.tenant,collective:principal.collective}}));
 let stopping=false;
 for(const signal of ['SIGINT','SIGTERM'] as const)process.once(signal,()=>{stopping=true;});
 try {while(!stopping){let worked=false;for(const principal of principals){const configured=credentials.some(c=>c.principal.tenant===principal.tenant&&c.principal.collective===principal.collective&&c.principal.agent===principal.agent&&c.principal.scopes.includes('tasks:write')&&Date.parse(c.expiresAt)>Date.now());if(configured&&await service.workOne(principal,{leaseSeconds,maxAttempts}))worked=true;}if(!worked)await new Promise(resolve=>setTimeout(resolve,pollMs));}}
 finally{await pool.end();}
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main();
