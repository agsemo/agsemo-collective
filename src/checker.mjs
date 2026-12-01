import {fork} from 'node:child_process';
import {createPublicKey} from 'node:crypto';
export function checkInSeparateProcess(input) {
 return new Promise((resolve,reject)=>{
  const worker=fork(new URL('./checker-worker.mjs',import.meta.url),[],{stdio:['ignore','ignore','ignore','ipc'],execArgv:[],env:{}});
  let settled=false;
  const finish=(error,result)=>{if(settled)return;settled=true;clearTimeout(timer);worker.kill();if(error)reject(error);else resolve(result);};
  const timer=setTimeout(()=>finish(Error('Checker timeout')),5000);
  worker.once('error',error=>finish(error));
  worker.once('exit',()=>{if(!settled)finish(Error('Checker exited without evidence'));});
  worker.once('message',message=>{
   if(message.error)return finish(Error(message.error));
   try {finish(null,{...message,publicKey:message.publicKey?createPublicKey(message.publicKey):null});}catch(error){finish(error);}
  });
  worker.send(input);
 });
}
