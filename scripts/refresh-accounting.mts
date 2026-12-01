import {PurchaseJournal} from '../src/purchase.mts';

const [operationId,journalDirectory]=process.argv.slice(2);
if(!operationId||!journalDirectory||process.argv.length!==4)throw Error('Usage: node scripts/refresh-accounting.mts OPERATION_ID JOURNAL_DIR');
const journal=new PurchaseJournal({directory:journalDirectory,apiKey:process.env.TELEGRAPH_API_KEY});
const supplement=await journal.refreshAccounting(operationId);
console.log(JSON.stringify(supplement));
