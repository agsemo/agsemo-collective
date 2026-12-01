import {Pool} from 'pg';
import {MemoryStorage} from '../src/storage.mts';
import {ScenarioStorage} from '../src/scenario-storage.mts';

const runId=process.argv[2];
if(!runId||process.argv.length!==3)throw Error('Usage: node scripts/read-scenario.mts RUN_ID');
const databaseUrl=process.env.SCENARIO_DATABASE_URL,tenant=process.env.MEMORY_TENANT,collective=process.env.MEMORY_COLLECTIVE;
if(!databaseUrl||!tenant?.trim()||!collective?.trim())throw Error('SCENARIO_DATABASE_URL, MEMORY_TENANT and MEMORY_COLLECTIVE are required');
const pool=new Pool({connectionString:databaseUrl,connectionTimeoutMillis:5000,statement_timeout:10000});
try{
 const report=await new ScenarioStorage(new MemoryStorage(pool)).getRun({tenant,collective},runId);
 if(!report)throw Error('Scenario run not found in the configured scope');
 console.log(JSON.stringify(report,null,2));
}finally{await pool.end();}
