import {runMultiFamilyPilot} from '../src/model-pair-multifamily.mts';

const args=process.argv.slice(2),read=(name:string)=>{const index=args.indexOf(name);return index<0?undefined:args[index+1];};
const output=read('--output'),protocol=read('--protocol'),sha256=read('--protocol-sha256');
if(!output||!protocol||!sha256){process.stderr.write('Usage: node scripts/model-pair-multifamily.mts --output DIR --protocol FILE --protocol-sha256 SHA256\n');process.exitCode=2;}
else runMultiFamilyPilot({output,protocolPath:protocol,protocolSha256:sha256,onProgress:event=>process.stdout.write(`${JSON.stringify(event)}\n`)}).then(report=>{
 process.stdout.write(`${JSON.stringify({status:report.status,comparison_valid:report.comparison_valid,pairs_attempted:report.pairs_attempted,stop_reason:report.stop_reason,output})}\n`);
},error=>{
 process.stderr.write(`${error instanceof Error?error.message:'Model-pair run failed'}\n`);process.exitCode=1;
});
