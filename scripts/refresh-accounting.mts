import {PostgresPurchaseJournal} from '../src/purchase-postgres.mts';
import {createConfiguredPurchaseJournal} from '../src/purchase-factory.mts';

const [operationId,journalDirectory]=process.argv.slice(2);
if(!operationId||!journalDirectory||process.argv.length!==4)throw Error('Usage: node scripts/refresh-accounting.mts OPERATION_ID JOURNAL_DIR');
if(process.env.PURCHASE_DATABASE_URL&&!process.env.PURCHASE_BUDGET_MICRO_USDC)throw Error('PURCHASE_BUDGET_MICRO_USDC required in PostgreSQL mode');
const configuredBudget=Number(process.env.PURCHASE_BUDGET_MICRO_USDC??'1');
const journal=createConfiguredPurchaseJournal({directory:journalDirectory,totalMicroUsdc:configuredBudget,apiKey:process.env.TELEGRAPH_API_KEY??''});
try{const supplement=await journal.refreshAccounting(operationId);console.log(JSON.stringify(supplement));}
finally{if(journal instanceof PostgresPurchaseJournal)await journal.close();}
