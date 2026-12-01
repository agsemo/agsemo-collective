import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {Pool} from 'pg';
import {MemoryStorage} from '../src/storage.mts';
import {loadTrustConfig} from '../src/trust-config.mts';
import type {Context} from '../src/memory.mts';

// Operator CLI only, scope and trust come from operator-managed configuration
async function main():Promise<void>{
 const [contextPath,...extra]=process.argv.slice(2);
 const databaseUrl=process.env.DATABASE_URL,trustPath=process.env.TRUST_CONFIG_PATH;
 const tenant=process.env.MEMORY_TENANT,collective=process.env.MEMORY_COLLECTIVE;
 if(!contextPath||extra.length)throw Error('Usage: node scripts/search-memory.mts CONTEXT.json');
 if(!databaseUrl||!trustPath||!tenant?.trim()||!collective?.trim())throw Error('DATABASE_URL, TRUST_CONFIG_PATH, MEMORY_TENANT and MEMORY_COLLECTIVE are required');
 const policy=await loadTrustConfig(trustPath);
 const input:unknown=JSON.parse(await readFile(contextPath,'utf8'));
 if(!input||typeof input!=='object'||Array.isArray(input))throw Error('Invalid memory context');
 const fields=['domain','contract_digest','contract_version','runner_fingerprint','capability_fingerprint'];
 const context=input as Record<string,unknown>;
 if(Object.keys(context).some(key=>![...fields,'read_write_class','conditions'].includes(key))||fields.some(key=>typeof context[key]!=='string'||!(context[key] as string).trim())||
  (context.read_write_class!==undefined&&typeof context.read_write_class!=='string')||
  (context.conditions!==undefined&&(!Array.isArray(context.conditions)||!context.conditions.every(x=>typeof x==='string'))))throw Error('Invalid memory context');
 const pool=new Pool({connectionString:databaseUrl});
 try{
  const capsules=await new MemoryStorage(pool).search(context as unknown as Context,{tenant,collective},policy);
  console.log(JSON.stringify({identity_trust:'operator-configured',tenant,collective,capsules}));
 }finally{await pool.end();}
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main();
