import {readFile} from 'node:fs/promises';
import {verifyEvidence} from '../src/evidence.mts';
const file=process.argv[2];if(!file)throw Error('Usage: node scripts/verify-evidence.mts REPORT.json');
const result=verifyEvidence(JSON.parse(await readFile(file,'utf8')));
console.log(JSON.stringify(result));if(!result.valid)process.exitCode=1;
