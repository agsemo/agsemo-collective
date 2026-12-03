import {writeFile,realpath} from 'node:fs/promises';
import {basename,dirname,isAbsolute,join,relative,resolve,sep} from 'node:path';
import {PostgresPurchaseJournal} from '../src/purchase-postgres.mts';
import {createConfiguredPurchaseJournal} from '../src/purchase-factory.mts';
import {buildPurchaseEvidence} from '../src/purchase-evidence.mts';

const usage='Usage: node scripts/export-purchase.mts ID JOURNAL_DIR OUTPUT_FILE [NETWORK_LABEL]';

// Prints only error codes or fixed messages, never raw file content (JSON parse errors can quote input)
function describe(error:unknown):string {
 if(error instanceof SyntaxError)return 'journal file is not valid JSON';
 const code=(error as {code?:unknown}|null)?.code;
 if(typeof code==='string')return `file system error ${code}`;
 return error instanceof Error?error.message:'unknown error';
}

// Real path of the output if it exists, otherwise the real parent directory joined with its name
async function resolvedOutput(path:string):Promise<string> {
 try {return await realpath(path);}
 catch(error) {
  if((error as {code?:unknown}).code!=='ENOENT')throw error;
  return join(await realpath(dirname(path)),basename(path));
 }
}

async function main(args:string[]):Promise<void> {
 if(args.length<3||args.length>4)throw Error(usage);
 const [id,journalArg,outputArg,networkLabel]=args;
 const journalDir=resolve(journalArg),output=resolve(outputArg);
 const journalReal=await realpath(journalDir),outputReal=await resolvedOutput(output);
 const offset=relative(journalReal,outputReal);
 const outside=offset==='..'||offset.startsWith('..'+sep)||isAbsolute(offset);
 if(offset===''||!outside)throw Error('Refusing to write inside the journal directory');
 if(process.env.PURCHASE_DATABASE_URL&&!process.env.PURCHASE_BUDGET_MICRO_USDC)throw Error('PURCHASE_BUDGET_MICRO_USDC required in PostgreSQL mode');
 // Inspection is read-only. No API key is passed, so no provider call is possible.
 const journal=createConfiguredPurchaseJournal({directory:journalDir,totalMicroUsdc:Number(process.env.PURCHASE_BUDGET_MICRO_USDC??'1')});
 try{
  const operation=await journal.inspect(id);
  const evidence=buildPurchaseEvidence(operation,networkLabel===undefined?{}:{networkLabel});
  const text=`${JSON.stringify(evidence,null,2)}\n`;
  // buildPurchaseEvidence performs the allowlist and context-aware secret scan,
  // including the narrow receipt-hash exception for validated provider receipts.
  await writeFile(output,text,{flag:'wx',mode:0o600});
  console.log(JSON.stringify({operation_id:evidence.operation_id,answer_sha256:evidence.answer_sha256,output}));
 }finally{if(journal instanceof PostgresPurchaseJournal)await journal.close();}
}

try {await main(process.argv.slice(2));}
catch(error) {
 console.error(`export failed: ${describe(error)}`);
 process.exitCode=1;
}
