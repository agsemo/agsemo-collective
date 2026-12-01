import {runModelPairPilot} from '../src/model-pair.mts';

const output=process.argv[2],rawCount=process.argv[3];
if(!output||process.argv.length>4)throw Error('Usage: node scripts/model-pair.mts OUTPUT_DIR [PAIR_COUNT]');
const count=rawCount===undefined?3:Number(rawCount);
const model=process.env.COLLECTIVE_LOCAL_MODEL??'qwen2.5-coder:7b';
const report=await runModelPairPilot({output,count,model,onProgress:event=>console.log(JSON.stringify(event))});
console.log(JSON.stringify({status:report.status,output,pairs_completed:report.pairs_completed,model:report.model,model_digest:report.model_digest}));
if(report.status!=='completed')process.exitCode=1;
