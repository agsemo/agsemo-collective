import {generateKeyPairSync} from 'node:crypto';
import {verifyInventoryResult} from './runtime.mjs';
import {signAttestation} from './memory.mjs';
process.once('message',({capsule,result,sourceItems,category})=>{
 try {
  const verification=verifyInventoryResult({result,sourceItems,category});
  if(!verification.passed){process.send({verification},()=>process.disconnect());return;}
  const {privateKey,publicKey}=generateKeyPairSync('ed25519');
  const attestation=signAttestation(capsule,{casesPassed:1,casesTotal:1,mode:'synthetic',checkerId:'isolated-checker'},privateKey);
  process.send({verification,attestation,publicKey:publicKey.export({type:'spki',format:'pem'})},()=>process.disconnect());
 }catch{process.send({error:'Checker rejected input'},()=>process.disconnect());}
});
