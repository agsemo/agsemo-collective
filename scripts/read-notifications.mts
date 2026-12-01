import {Pool} from 'pg';
import {OutboxConsumer} from '../src/outbox-consumer.mts';

const databaseUrl=process.env.DATABASE_URL,tenant=process.env.MEMORY_TENANT,collective=process.env.MEMORY_COLLECTIVE;
if(!databaseUrl||!tenant?.trim()||!collective?.trim())throw Error('DATABASE_URL, MEMORY_TENANT and MEMORY_COLLECTIVE are required');
const pool=new Pool({connectionString:databaseUrl,connectionTimeoutMillis:5000,statement_timeout:10000});
try{console.log(JSON.stringify(await new OutboxConsumer(pool).listNotifications({tenant,collective}),null,2));}
finally{await pool.end();}
