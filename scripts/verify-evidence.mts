import {readFile} from 'node:fs/promises';
import {verifyEvidence} from '../src/evidence.mts';
const file=process.argv[2];if(!file)throw Error('Usage: node scripts/verify-evidence.mts REPORT.json');
const parsed:unknown=JSON.parse(await readFile(file,'utf8'));
const source=typeof parsed==='object'&&parsed!==null&&'bundle_format' in parsed&&parsed.bundle_format==='agsemo-console-evidence/1'&&'source_report' in parsed?parsed.source_report:parsed;
const result=verifyEvidence(source);
console.log(JSON.stringify(result));if(!result.valid)process.exitCode=1;
