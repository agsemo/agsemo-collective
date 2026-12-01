import {createPublicKey} from 'node:crypto';
import {verifyCapsule,verifyAttestation,type Capsule,type Attestation} from './memory.mts';
import {verifyInventoryResult,type InventoryRow} from './runtime.mts';
import {isRecord} from './wire.mts';

// Embedded keys establish internal consistency, not external identity trust
export function verifyEvidence(value:unknown):{valid:boolean;identityTrust:'embedded-only';reason:string|null} {
 const fail=(reason:string)=>({valid:false,identityTrust:'embedded-only' as const,reason});
 try {
  if(!isRecord(value)||!isRecord(value.verification_keys)||typeof value.verification_keys.author!=='string'||typeof value.verification_keys.checker!=='string'||!isRecord(value.capsule)||!isRecord(value.attestation)||!isRecord(value.inputs)||!Array.isArray(value.agents))return fail('Invalid evidence shape');
  const capsule=value.capsule as unknown as Capsule,attestation=value.attestation as unknown as Attestation;
  const author=createPublicKey(value.verification_keys.author),checker=createPublicKey(value.verification_keys.checker);
  if(author.export({type:'spki',format:'der'}).equals(checker.export({type:'spki',format:'der'})))return fail('Author and checker keys coincide');
  if(!verifyCapsule(capsule,new Map([[capsule.integrity.key_id,author]])))return fail('Invalid capsule signature');
  if(!verifyAttestation(capsule,attestation,new Map([[attestation.checker_id,checker]]),'synthetic'))return fail('Invalid checker signature');
  if(value.agents.length!==2)return fail('Expected A and B results');
  for(const name of ['A','B']){
   const agent=value.agents.find(a=>isRecord(a)&&a.agent===name);
   const source=value.inputs[name];
   if(!isRecord(agent)||!Array.isArray(source)||!source.every(r=>isRecord(r)&&typeof r.id==='string'&&typeof r.category==='string'))return fail('Invalid dataset');
   if(!verifyInventoryResult({result:{category:'fire',records:agent.records},sourceItems:source as InventoryRow[],category:'fire'}).passed)return fail('Result does not match source records');
  }
  return {valid:true,identityTrust:'embedded-only',reason:null};
 }catch{return fail('Evidence verification failed');}
}
