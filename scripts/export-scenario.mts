import { mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, join } from 'node:path';
import { runScenario } from '../src/scenario.mts';
import { createScenarioManifest } from '../src/scenario-export.mts';
import {Pool} from 'pg';
import {MemoryStorage} from '../src/storage.mts';
import {ScenarioStorage} from '../src/scenario-storage.mts';

const execFileAsync = promisify(execFile);
const outputArg = process.argv[2];
if (!outputArg || process.argv.length !== 3) throw new Error('Usage: node scripts/export-scenario.mts OUTPUT_DIR');
const output = resolve(outputArg);
const databaseUrl=process.env.SCENARIO_DATABASE_URL;
const tenant=process.env.MEMORY_TENANT,collective=process.env.MEMORY_COLLECTIVE;
if([databaseUrl,tenant,collective].some(value=>value!==undefined)&&![databaseUrl,tenant,collective].every(value=>typeof value==='string'&&value.trim()))throw Error('SCENARIO_DATABASE_URL, MEMORY_TENANT and MEMORY_COLLECTIVE must be configured together');
// Refuse an existing destination before running or persisting any scenario
await mkdir(output, { recursive: false });
const repository = new URL('../', import.meta.url);
const revision = await execFileAsync('git', ['rev-parse', 'HEAD'], {cwd: repository}).then(x => x.stdout.trim()).catch(() => null);
const sourceClean = await execFileAsync('git', ['status', '--porcelain'], {cwd: repository}).then(x => x.stdout.trim()==='').catch(() => null);
const pool=databaseUrl?new Pool({connectionString:databaseUrl}):undefined;
const report = await (async()=>{
 try{return await runScenario({seed:'reproducibility-v1',...(pool?{access:{tenant:tenant!,collective:collective!},scenarioStorage:new ScenarioStorage(new MemoryStorage(pool))}:{})});}
 finally{if(pool)await pool.end();}
})();
if(report.raw.persistence?.atomic)console.log(JSON.stringify({persisted_run_id:report.run_id}));
const reportJson = `${JSON.stringify(report, null, 2)}\n`;
const command = 'node scripts/export-scenario.mts evidence-bundle';
const manifest = createScenarioManifest(report, reportJson, revision, process.version, command, undefined, sourceClean);
// Keep partial output for diagnosis if a write fails, never remove a caller-selected directory
await writeFile(join(output,'report.json'), reportJson, { flag: 'wx' });
await writeFile(join(output,'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ output: outputArg, files: Object.keys(manifest.files), run_id: report.run_id, source_revision: revision }));
