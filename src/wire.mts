export function isRecord(value:unknown):value is Record<string,unknown> {
 return value!==null&&typeof value==='object'&&!Array.isArray(value);
}
export interface JsonResponse {ok:boolean;status:number;json():Promise<unknown>;text?():Promise<string>}
export type JsonFetch=(url:string|URL,options?:RequestInit)=>Promise<JsonResponse>;
