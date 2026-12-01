import {Pool} from 'pg';
import {setTimeout as delay} from 'node:timers/promises';
import {fileURLToPath} from 'node:url';
import {OutboxConsumer} from '../src/outbox-consumer.mts';

export function outboxWorkerConfig(env:NodeJS.ProcessEnv):{databaseUrl:string;tenant:string;pollMs:number;batchSize:number}{
 const databaseUrl=env.DATABASE_URL,tenant=env.MEMORY_TENANT;
 if(!databaseUrl||!tenant?.trim())throw Error('DATABASE_URL and MEMORY_TENANT are required');
 const pollMs=Number(env.OUTBOX_POLL_MS??1000),batchSize=Number(env.OUTBOX_BATCH_SIZE??20);
 if(!Number.isSafeInteger(pollMs)||pollMs<50||pollMs>60000)throw Error('Invalid OUTBOX_POLL_MS');
 if(!Number.isSafeInteger(batchSize)||batchSize<1||batchSize>100)throw Error('Invalid OUTBOX_BATCH_SIZE');
 return {databaseUrl,tenant,pollMs,batchSize};
}

async function main():Promise<void>{
 const config=outboxWorkerConfig(process.env);
 const pool=new Pool({connectionString:config.databaseUrl,connectionTimeoutMillis:5000,statement_timeout:10000});
 const consumer=new OutboxConsumer(pool),stop=new AbortController();
 const onSignal=()=>stop.abort();
 process.once('SIGINT',onSignal);process.once('SIGTERM',onSignal);
 try{
  while(!stop.signal.aborted){
   try{
    const result=await consumer.drain(config.tenant,config.batchSize);
    if(result.delivered||result.failed)console.log(JSON.stringify({kind:'outbox-cycle',...result}));
   }catch{
    // Database errors can include credentials or private payloads, keep them out of shared logs
    console.error(JSON.stringify({kind:'outbox-cycle',error:'Delivery cycle failed, records remain pending'}));
   }
   try{await delay(config.pollMs,undefined,{signal:stop.signal});}catch(error){if(!stop.signal.aborted)throw error;}
  }
 }finally{
  process.removeListener('SIGINT',onSignal);process.removeListener('SIGTERM',onSignal);
  await pool.end();
 }
}
if(process.argv[1]===fileURLToPath(import.meta.url))await main();
