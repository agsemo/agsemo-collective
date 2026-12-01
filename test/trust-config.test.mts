import test from 'node:test';
import assert from 'node:assert/strict';
import {generateKeyPairSync,type KeyObject} from 'node:crypto';
import {mkdtemp,readFile,rm,writeFile} from 'node:fs/promises';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {loadTrustConfig,parseTrustConfig} from '../src/trust-config.mts';

const author=generateKeyPairSync('ed25519'),checker=generateKeyPairSync('ed25519');
const authorPem=author.publicKey.export({type:'spki',format:'pem'}).toString();
const checkerPem=checker.publicKey.export({type:'spki',format:'pem'}).toString();
const config={version:1,authors:{'author-a':authorPem},checkers:{'checker-a':checkerPem},revoked:['retired-key']};

test('trust config loads trusted public Ed25519 keys and revocations',async()=>{
 const policy=parseTrustConfig(config);
 assert.ok(policy.keys instanceof Map);assert.ok(policy.checkerKeys instanceof Map);
 assert.equal((policy.keys as ReadonlyMap<string,KeyObject>).get('author-a')?.asymmetricKeyType,'ed25519');
 assert.equal((policy.checkerKeys as ReadonlyMap<string,KeyObject>).get('checker-a')?.asymmetricKeyType,'ed25519');
 assert.deepEqual([...policy.revokedKeys??[]],['retired-key']);
 const dir=await mkdtemp(join(tmpdir(),'collective-trust-'));
 try{
  const path=join(dir,'trust.json');await writeFile(path,JSON.stringify(config),'utf8');
  const loaded=await loadTrustConfig(path);
  assert.equal((loaded.keys as ReadonlyMap<string,KeyObject>).get('author-a')?.export({type:'spki',format:'der'}).equals(author.publicKey.export({type:'spki',format:'der'})),true);
  assert.equal(await readFile(path,'utf8').then(text=>text.includes('PRIVATE KEY')),false);
 }finally{await rm(dir,{recursive:true,force:true});}
});

test('trust config rejects malformed, duplicate, private, and non-Ed25519 keys',()=>{
 assert.throws(()=>parseTrustConfig('{"version":1,"version":1,"authors":{},"checkers":{},"revoked":[]}'),/Duplicate trust config field/);
 assert.throws(()=>parseTrustConfig({...config,extra:true}),/version 1/);
 assert.throws(()=>parseTrustConfig({...config,authors:{'not valid id':authorPem}}),/Invalid authors key id/);
 assert.throws(()=>parseTrustConfig({...config,checkers:{'author-a':checkerPem}}),/Duplicate trusted key id/);
 assert.throws(()=>parseTrustConfig({...config,checkers:{'alias':authorPem}}),/Duplicate trusted public key material/);
 assert.throws(()=>parseTrustConfig({...config,revoked:['x','x']}),/Duplicate revoked key id/);
 assert.throws(()=>parseTrustConfig({...config,authors:{bad:'not a PEM key'}}),/Invalid public Ed25519 key/);
 assert.throws(()=>parseTrustConfig({...config,authors:{'private-key':author.privateKey.export({type:'pkcs8',format:'pem'}).toString()}}),/Invalid public Ed25519 key/);
 const rsa=generateKeyPairSync('rsa',{modulusLength:2048});
 assert.throws(()=>parseTrustConfig({...config,authors:{rsa:rsa.publicKey.export({type:'spki',format:'pem'}).toString()}}),/must be a public Ed25519 key/);
 assert.throws(()=>parseTrustConfig({...config,revoked:['bad id']}),/revoked must be/);
});
