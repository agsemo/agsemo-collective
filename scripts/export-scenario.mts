import { mkdir, writeFile } from 'node:fs/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { resolve, join } from 'node:path';
import { runScenario } from '../src/scenario.mts';
import { createScenarioManifest } from '../src/scenario-export.mts';

const execFileAsync = promisify(execFile);
const outputArg = process.argv[2];
if (!outputArg || process.argv.length !== 3) throw new Error('Usage: node scripts/export-scenario.mts OUTPUT_DIR');
const output = resolve(outputArg);
const repository = new URL('../', import.meta.url);
const revision = await execFileAsync('git', ['rev-parse', 'HEAD'], {cwd: repository}).then(x => x.stdout.trim()).catch(() => null);
const sourceClean = await execFileAsync('git', ['status', '--porcelain'], {cwd: repository}).then(x => x.stdout.trim()==='').catch(() => null);
const report = await runScenario({ seed: 'reproducibility-v1' });
const reportJson = `${JSON.stringify(report, null, 2)}\n`;
const command = 'node scripts/export-scenario.mts evidence-bundle';
const manifest = createScenarioManifest(report, reportJson, revision, process.version, command, undefined, sourceClean);
await mkdir(output, { recursive: false });
// Keep partial output for diagnosis if a write fails, never remove a caller-selected directory
await writeFile(join(output,'report.json'), reportJson, { flag: 'wx' });
await writeFile(join(output,'manifest.json'), `${JSON.stringify(manifest, null, 2)}\n`, { flag: 'wx' });
console.log(JSON.stringify({ output: outputArg, files: Object.keys(manifest.files), source_revision: revision }));
