import {PurchaseJournal} from './purchase.mts';
import {PostgresPurchaseJournal} from './purchase-postgres.mts';
import type {JsonFetch} from './wire.mts';

export type PurchaseJournalBackend=PurchaseJournal|PostgresPurchaseJournal;
/** Shared factory used by the autonomous CLI and tests; PostgreSQL is opt-in and fail-closed. */
export function createPurchaseJournal({directory,totalMicroUsdc,apiKey,databaseUrl,accountId,fetchImpl}:{directory:string;totalMicroUsdc:number;apiKey?:string;databaseUrl?:string;accountId?:string;fetchImpl?:JsonFetch}):PurchaseJournalBackend{
 if(Boolean(databaseUrl)!==Boolean(accountId))throw Error('PURCHASE_DATABASE_URL and PURCHASE_ACCOUNT_ID must be configured together');
 if(databaseUrl)return new PostgresPurchaseJournal({databaseUrl,accountId:accountId!,totalMicroUsdc,apiKey,...(fetchImpl?{fetchImpl}:{})});
 return new PurchaseJournal({directory,totalMicroUsdc,apiKey,...(fetchImpl?{fetchImpl}:{})});
}
/** CLI composition helper, kept injectable so tests exercise the same backend selection as commands. */
export function createConfiguredPurchaseJournal({directory,totalMicroUsdc,apiKey,environment=process.env,fetchImpl}:{directory:string;totalMicroUsdc:number;apiKey?:string;environment?:NodeJS.ProcessEnv;fetchImpl?:JsonFetch}):PurchaseJournalBackend{
 return createPurchaseJournal({directory,totalMicroUsdc,apiKey,databaseUrl:environment.PURCHASE_DATABASE_URL,accountId:environment.PURCHASE_ACCOUNT_ID,fetchImpl});
}
