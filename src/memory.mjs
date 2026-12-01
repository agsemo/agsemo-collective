import { createHash, sign, verify } from 'node:crypto';
function validateJson(value, seen=new Set()) {
 if(value===null||typeof value==='string'||typeof value==='boolean') return;
 if(typeof value==='number'&&Number.isFinite(value)) return;
 if(typeof value!=='object'||seen.has(value)) throw new TypeError('payload must be finite JSON data');
 seen.add(value); if(Array.isArray(value)) value.forEach(v=>validateJson(v,seen)); else { if(Object.getPrototypeOf(value)!==Object.prototype) throw new TypeError('payload must be plain JSON'); for(const [k,v] of Object.entries(value)){if(v===undefined) throw new TypeError('undefined is not JSON'); validateJson(v,seen);} } seen.delete(value);
}
const canonical=v=>{validateJson(v); if(Array.isArray(v)) return `[${v.map(canonical).join(',')}]`; if(v&&typeof v==='object') return `{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${canonical(v[k])}`).join(',')}}`; return JSON.stringify(v);};
const payloadOf=c=>{const {integrity,...p}=c;return p;};
const freezeDeep=o=>{if(o&&typeof o==='object'){Object.values(o).forEach(freezeDeep);Object.freeze(o);}return o;};
export const capsuleDigest=c=>createHash('sha256').update(canonical(payloadOf(c))).digest('hex');
export function signCapsule(payload,privateKey,keyId){if(!payload||payload.kind!=='procedure'||!keyId)throw new TypeError('procedure and key id required');const body=structuredClone(payload);validateJson(body);return freezeDeep({...body,integrity:{algorithm:'Ed25519-SHA256',key_id:keyId,digest:capsuleDigest(body),signature:sign(null,Buffer.from(canonical(body)),privateKey).toString('base64')}});}
export function verifyCapsule(c,keys,revoked=new Set()){try{const id=c?.integrity?.key_id,key=keys instanceof Map?keys.get(id):keys?.[id];if(!key||revoked.has(id)||c.integrity.algorithm!=='Ed25519-SHA256')return false;const b=payloadOf(c),bytes=Buffer.from(canonical(b));return c.integrity.digest===capsuleDigest(b)&&verify(null,bytes,key,Buffer.from(c.integrity.signature,'base64'));}catch{return false;}}
export function isApplicable(c,ctx){if(!ctx||!c?.environment||!c?.applicability||!ctx.domain||!ctx.contract_digest||!ctx.contract_version||!ctx.runner_fingerprint||!ctx.capability_fingerprint)return false;const a=c.applicability,e=c.environment,valid=Date.parse(c.validity?.expires_at);return Number.isFinite(valid)&&valid>Date.now()&&e.domain===ctx.domain&&e.contract_digest===ctx.contract_digest&&e.contract_version===ctx.contract_version&&e.runner_fingerprint===ctx.runner_fingerprint&&e.capability_fingerprint===ctx.capability_fingerprint&&a.domain===ctx.domain&&(!a.read_write_class||a.read_write_class===ctx.read_write_class)&&!(a.forbidden_conditions??[]).some(x=>ctx.conditions?.includes(x))&&(a.required_conditions??[]).every(x=>ctx.conditions?.includes(x));}

function validatePublication(c) {
 if(typeof c.capsule_id!=='string'||!c.capsule_id||!Number.isSafeInteger(c.version)||c.version<1)throw Error('Capsule id and positive version required');
 if(!c.scope?.tenant||!c.scope?.collective)throw Error('Tenant and collective scope required');
 for(const field of ['domain','contract_digest','contract_version','runner_fingerprint','capability_fingerprint'])if(typeof c.environment?.[field]!=='string'||!c.environment[field])throw Error('Complete environment required');
 if(c.applicability?.domain!==c.environment.domain)throw Error('Applicability domain mismatch');
 if(!Array.isArray(c.procedure?.steps)||!c.procedure.steps.length)throw Error('Procedure steps required');
 if(!Number.isFinite(Date.parse(c.validity?.expires_at))||Date.parse(c.validity.expires_at)<=Date.now())throw Error('Unexpired validity required');
}
export function signAttestation(capsule,{casesPassed,casesTotal,mode,checkerId},privateKey) {
 const payload={capsule_digest:capsuleDigest(capsule),cases_passed:casesPassed,cases_total:casesTotal,evidence_mode:mode,checker_id:checkerId};
 validateJson(payload);
 return freezeDeep({...payload,signature:sign(null,Buffer.from(canonical(payload)),privateKey).toString('base64')});
}
function verifyAttestation(c,a,checkerKeys,mode) {
 try {
  if(!a||a.capsule_digest!==capsuleDigest(c)||a.evidence_mode!==mode||!Number.isSafeInteger(a.cases_total)||a.cases_total<1||a.cases_passed!==a.cases_total)return false;
  const key=checkerKeys.get(a.checker_id);
  if(!key||a.checker_id===c.integrity.key_id)return false;
  const {signature,...payload}=a;
  return verify(null,Buffer.from(canonical(payload)),key,Buffer.from(signature,'base64'));
 }catch{return false;}
}
export class CollectiveMemory {
 #keys;#checkerKeys;#mode;#revokedKeys;#items=new Map();#outcomes=[];
 constructor({keys,checkerKeys=new Map(),mode='synthetic',revokedKeys=new Set()}={}) {
  if(!keys)throw Error('Trusted key registry required');
  if(!['synthetic','live'].includes(mode))throw Error('Invalid evidence mode');
  this.#keys=new Map(keys instanceof Map?keys:Object.entries(keys));
  this.#checkerKeys=new Map(checkerKeys);this.#mode=mode;this.#revokedKeys=new Set(revokedKeys);
 }
 revokeKey(id){this.#revokedKeys.add(id);}
 publish(c,attestation) {
  validatePublication(c);
  if(!verifyCapsule(c,this.#keys,this.#revokedKeys))throw Error('Invalid or untrusted signature');
  if(!verifyAttestation(c,attestation,this.#checkerKeys,this.#mode)||this.#revokedKeys.has(attestation.checker_id))throw Error('Verified checker attestation required');
  const author=this.#keys.get(c.integrity.key_id),checker=this.#checkerKeys.get(attestation.checker_id);
  if(author.export({type:'spki',format:'der'}).equals(checker.export({type:'spki',format:'der'})))throw Error('Author cannot attest its own capsule');
  if(this.#items.has(c.capsule_id))throw Error('Capsule already exists');
  this.#items.set(c.capsule_id,{capsule:freezeDeep(structuredClone(c)),attestation:freezeDeep(structuredClone(attestation)),status:'active'});
 }
 search(ctx,access) {
  if(!access?.tenant||!access?.collective)throw Error('Authenticated tenant and collective required');
  return [...this.#items.values()].filter(x=>x.status==='active'&&!this.#revokedKeys.has(x.attestation.checker_id)&&verifyCapsule(x.capsule,this.#keys,this.#revokedKeys)&&x.capsule.scope.tenant===access.tenant&&x.capsule.scope.collective===access.collective&&isApplicable(x.capsule,ctx)).map(x=>structuredClone(x.capsule));
 }
 revoke(id,reason){const i=this.#items.get(id);if(!i)return false;i.status='revoked';i.reason=String(reason);return true;}
 recordOutcome(id,outcome){if(!this.#items.has(id))throw Error('Unknown capsule');this.#outcomes.push(freezeDeep({...structuredClone(outcome),capsule_id:id,recorded_at:new Date().toISOString()}));}
 outcomes(id){return this.#outcomes.filter(x=>x.capsule_id===id).map(x=>structuredClone(x));}
 provenance(id){return structuredClone(this.#items.get(id)?.capsule.provenance_roots??[]);}
}
