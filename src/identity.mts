import {createHash,timingSafeEqual} from 'node:crypto';
export type Scope='tasks:write'|'tasks:read'|'execution:demo'|'execution:scenario';
export interface Principal {tenant:string;collective:string;agent:string;scopes:ReadonlyArray<Scope>}
export interface Credential {token:string;principal:Principal;expiresAt:string}
export function identityResolver(credentials:Credential[]):(authorization:string|undefined)=>Principal|null {
 const entries=credentials.map(c=>{
  if(c.token.length<24||!c.principal.tenant||!c.principal.collective||!c.principal.agent||!Number.isFinite(Date.parse(c.expiresAt)))throw Error('Invalid workload credential');
  return {hash:createHash('sha256').update(c.token).digest(),principal:structuredClone(c.principal),expires:Date.parse(c.expiresAt)};
 });
 return header=>{
  if(!header?.startsWith('Bearer '))return null;
  const hash=createHash('sha256').update(header.slice(7)).digest();
  const entry=entries.find(e=>timingSafeEqual(hash,e.hash)&&e.expires>Date.now());
  return entry?structuredClone(entry.principal):null;
 };
}
export function parseCredentials(input:unknown):Credential[] {
 if(!Array.isArray(input))throw Error('Credential config must be an array');
 return input.map((c:unknown)=>{
  if(!c||typeof c!=='object')throw Error('Invalid credential');
  const value=c as Record<string,unknown>,p=value.principal;
  if(typeof value.token!=='string'||typeof value.expiresAt!=='string'||!p||typeof p!=='object')throw Error('Invalid credential');
  const principal=p as Record<string,unknown>;
  if(typeof principal.tenant!=='string'||typeof principal.collective!=='string'||typeof principal.agent!=='string'||!Array.isArray(principal.scopes)||!principal.scopes.every(s=>s==='tasks:read'||s==='tasks:write'||s==='execution:demo'||s==='execution:scenario'))throw Error('Invalid principal');
  return {token:value.token,expiresAt:value.expiresAt,principal:{tenant:principal.tenant,collective:principal.collective,agent:principal.agent,scopes:principal.scopes}};
 });
}
