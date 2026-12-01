import {createPublicKey,type KeyObject} from 'node:crypto';
import {readFile} from 'node:fs/promises';
import type {CollectiveMemory} from './memory.mts';

type TrustPolicy=ConstructorParameters<typeof CollectiveMemory>[0];
const idPattern=/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;

function parseJsonWithoutDuplicateFields(text:string):unknown{
 if(Buffer.byteLength(text,'utf8')>1_048_576)throw Error('Trust config exceeds 1 MiB');
 let at=0;
 const ws=()=>{while(/\s/.test(text[at]??''))at++;};
 const string=():string=>{
  const start=at;if(text[at]!=='"')throw Error('Malformed trust config JSON');at++;
  while(at<text.length){if(text[at]==='\\'){at+=2;continue;}if(text[at++]==='"')return JSON.parse(text.slice(start,at)) as string;}
  throw Error('Malformed trust config JSON');
 };
 const value=(depth=0):void=>{
  if(depth>32)throw Error('Trust config nesting exceeds 32 levels');
  ws();const ch=text[at];
  if(ch==='{'){
   at++;ws();const seen=new Set<string>();if(text[at]==='}'){at++;return;}
   while(at<text.length){ws();const key=string();if(seen.has(key))throw Error(`Duplicate trust config field: ${key}`);seen.add(key);ws();if(text[at++]!==':')throw Error('Malformed trust config JSON');value(depth+1);ws();const sep=text[at++];if(sep==='}')return;if(sep!==',')throw Error('Malformed trust config JSON');}
   throw Error('Malformed trust config JSON');
  }
  if(ch==='['){at++;ws();if(text[at]===']'){at++;return;}while(at<text.length){value(depth+1);ws();const sep=text[at++];if(sep===']')return;if(sep!==',')throw Error('Malformed trust config JSON');}throw Error('Malformed trust config JSON');}
  if(ch==='"'){string();return;}
  const start=at;while(at<text.length&&!/[\s,}\]]/.test(text[at]!))at++;if(start===at)throw Error('Malformed trust config JSON');
 };
 value();ws();if(at!==text.length)throw Error('Malformed trust config JSON');return JSON.parse(text);
}

function record(value:unknown,label:string):Record<string,unknown>{
 if(!value||typeof value!=='object'||Array.isArray(value)||Object.getPrototypeOf(value)!==Object.prototype)throw Error(`${label} must be an object`);
 return value as Record<string,unknown>;
}

function keyRegistry(value:unknown,label:string,ids:Set<string>,fingerprints:Set<string>):Map<string,KeyObject>{
 const entries=record(value,label),result=new Map<string,KeyObject>();
 if(Object.keys(entries).length>256)throw Error(`${label} contains more than 256 keys`);
 for(const [id,pem] of Object.entries(entries)){
  if(!idPattern.test(id))throw Error(`Invalid ${label} key id: ${id}`);
  if(ids.has(id))throw Error(`Duplicate trusted key id: ${id}`);ids.add(id);
  if(typeof pem!=='string'||pem.length>8192||!/^-----BEGIN PUBLIC KEY-----\s*[A-Za-z0-9+/=\r\n]+-----END PUBLIC KEY-----\s*$/.test(pem)||pem.includes('PRIVATE KEY'))throw Error(`Invalid public Ed25519 key for ${id}`);
  let key:KeyObject;try{key=createPublicKey(pem);}catch{throw Error(`Invalid public Ed25519 key for ${id}`);}
  if(key.type!=='public'||key.asymmetricKeyType!=='ed25519')throw Error(`Trusted key ${id} must be a public Ed25519 key`);
  const fingerprint=key.export({type:'spki',format:'der'}).toString('base64');
  if(fingerprints.has(fingerprint))throw Error(`Duplicate trusted public key material: ${id}`);fingerprints.add(fingerprint);
  result.set(id,key);
 }
 return result;
}

export function parseTrustConfig(value:unknown):TrustPolicy{
 const config=typeof value==='string'?parseJsonWithoutDuplicateFields(value):value;
 const root=record(config,'Trust config');
 if(Object.keys(root).some(key=>!['version','authors','checkers','revoked'].includes(key))||root.version!==1)throw Error('Trust config must contain only version 1, authors, checkers, and revoked');
 const ids=new Set<string>(),fingerprints=new Set<string>();
 const keys=keyRegistry(root.authors,'authors',ids,fingerprints),checkerKeys=keyRegistry(root.checkers,'checkers',ids,fingerprints);
 if(!Array.isArray(root.revoked)||root.revoked.length>512||!root.revoked.every(id=>typeof id==='string'&&idPattern.test(id)))throw Error('revoked must be an array of up to 512 valid key ids');
 const revokedKeys=new Set(root.revoked as string[]);if(revokedKeys.size!==root.revoked.length)throw Error('Duplicate revoked key id');
 return {keys,checkerKeys,revokedKeys};
}

export async function loadTrustConfig(path:string):Promise<TrustPolicy>{
 if(typeof path!=='string'||!path.trim())throw Error('Trust config path required');
 return parseTrustConfig(await readFile(path,'utf8'));
}
