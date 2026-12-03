import {DurableTaskService} from './durable-tasks.mts';
import type {Principal,Scope} from './identity.mts';
import {identityResolver,parseCredentials,type Credential} from './identity.mts';
import {TaskService,TaskError} from './tasks.mts';
import {Pool} from 'pg';
import {MemoryStorage} from './storage.mts';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {runDemo} from './demo.mts';
import {runScenario} from './scenario.mts';
import {isIP} from 'node:net';

const MAX_EXECUTION_BODY=1024,MAX_EXECUTION_CONCURRENCY=4,EXECUTION_WINDOW_MS=60_000,EXECUTION_REQUESTS_PER_WINDOW=30;
function isLoopback(host:string):boolean{return host==='127.0.0.1'||host==='::1'||host==='[::1]'||host==='localhost';}
function isLoopbackAddress(address:string|undefined):boolean{return address==='127.0.0.1'||address==='::1'||!!address?.startsWith('::ffff:127.');}
export function assertBindAllowed(host:string,credentials:Credential[],trustedOrigin?:string):void {
 if(isLoopback(host))return;
 if(isIP(host)===0&&host!=='0.0.0.0'&&host!=='::')throw Error('Non-loopback bind requires a literal IP address');
 if(!trustedOrigin)throw Error('Non-loopback bind requires TRUSTED_ORIGIN');
 let origin:URL;try{origin=new URL(trustedOrigin);}catch{throw Error('Invalid TRUSTED_ORIGIN');}
 if(!['http:','https:'].includes(origin.protocol)||origin.origin!==trustedOrigin||origin.username||origin.password)throw Error('Invalid TRUSTED_ORIGIN');
 if(!credentials.some(c=>c.principal.scopes.some(s=>s==='execution:demo'||s==='execution:scenario')))throw Error('Non-loopback bind requires an execution-scoped credential');
}

function htmlForMode(html: string, value: string | undefined): string {
 const mode=value==='live'||value==='viewer'||value==='local'?value:'viewer';
 return html.replace('</head>',`<meta name="collective-mode" content="${mode}"></head>`);
}

export function createApp({storage,credentials=[],executionRequired=false,trustedOrigin,limits={}}:{storage?:MemoryStorage;credentials?:Credential[];executionRequired?:boolean;trustedOrigin?:string;limits?:{bodyBytes?:number;concurrency?:number;requestsPerWindow?:number;windowMs?:number}}={}) {
 const resolveIdentity=identityResolver(credentials);
 const bodyLimit=limits.bodyBytes??MAX_EXECUTION_BODY,concurrencyLimit=limits.concurrency??MAX_EXECUTION_CONCURRENCY,requestLimit=limits.requestsPerWindow??EXECUTION_REQUESTS_PER_WINDOW,windowMs=limits.windowMs??EXECUTION_WINDOW_MS;
 if(![bodyLimit,concurrencyLimit,requestLimit,windowMs].every(Number.isSafeInteger)||bodyLimit<1||concurrencyLimit<1||requestLimit<1||windowMs<1)throw Error('Execution limits must be positive safe integers');
 let active=0;const waiters:Array<()=>void>=[],windows=new Map<string,{start:number;count:number}>();
 const rateAllowed=(key:string):boolean=>{const now=Date.now(),entry=windows.get(key);if(!entry||now-entry.start>=windowMs){if(!entry&&windows.size>=4096){for(const [ip,value] of windows)if(now-value.start>=windowMs)windows.delete(ip);if(windows.size>=4096)return false;}windows.set(key,{start:now,count:1});return true;}entry.count++;return entry.count<=requestLimit;};
 const acquire=async(wait:boolean):Promise<(()=>void)|null>=>{
  let reserved=false;if(active>=concurrencyLimit){if(!wait)return null;await new Promise<void>(resolve=>waiters.push(resolve));reserved=true;}
  if(!reserved)active++;let released=false;return()=>{if(released)return;released=true;const next=waiters.shift();if(next)next();else active--;};
 };
 const requestAllowed=(req:import('node:http').IncomingMessage,res:import('node:http').ServerResponse,scopes:ReadonlyArray<Scope>)=>{
  const exposed=executionRequired||!isLoopbackAddress(req.socket.localAddress);
  const principal=resolveIdentity(req.headers.authorization);
  if(exposed&&(!principal||!scopes.every(scope=>principal.scopes.includes(scope)))){res.writeHead(401,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify({error:'Unauthorized'}));return false;}
  if(req.headers.origin!==undefined){let supplied:URL;try{supplied=new URL(req.headers.origin);}catch{res.writeHead(403);res.end(JSON.stringify({error:'Origin rejected'}));return false;}
   const valid=exposed?!!trustedOrigin&&supplied.origin===trustedOrigin&&req.headers.origin===supplied.origin&&req.headers.host===supplied.host
    :['http:','https:'].includes(supplied.protocol)&&!supplied.username&&!supplied.password&&isLoopback(supplied.hostname)&&req.headers.host===supplied.host;
   if(!valid){res.writeHead(403);res.end(JSON.stringify({error:'Origin rejected'}));return false;}}
  return principal??true;
 };
 const executeBounded=async(req:import('node:http').IncomingMessage,res:import('node:http').ServerResponse,run:()=>Promise<unknown>)=>{
  let bytes=0,body='';try{for await(const chunk of req){bytes+=Buffer.byteLength(chunk);if(bytes>bodyLimit){res.writeHead(413,{'content-type':'application/json'});res.end(JSON.stringify({error:'Payload too large'}));return;}body+=chunk.toString();}}catch{return;}
  let payload:unknown;try{payload=JSON.parse(body);}catch{res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:'Invalid JSON'}));return;}
  if(!payload||typeof payload!=='object'||Array.isArray(payload)||Object.keys(payload).length!==0){res.writeHead(400,{'content-type':'application/json'});res.end(JSON.stringify({error:'Expected empty JSON object'}));return;}
  const key=req.socket.remoteAddress??'unknown';if(!rateAllowed(key)){res.writeHead(429,{'content-type':'application/json','retry-after':String(Math.ceil(windowMs/1000))});res.end(JSON.stringify({error:'Rate limit exceeded'}));return;}
  const release=await acquire(false);if(!release){res.writeHead(503,{'content-type':'application/json','retry-after':'1'});res.end(JSON.stringify({error:'Execution capacity unavailable'}));return;}
  try{const result=await run();res.writeHead(200,{'content-type':'application/json','cache-control':'no-store'});res.end(JSON.stringify(result));}finally{release();}
 };
 const execute=async(principal:Principal)=>{const release=await acquire(true);if(!release)throw new Error('Execution capacity unavailable');try{return await runDemo({storage,access:{tenant:principal.tenant,collective:principal.collective}});}finally{release();}};
 const tasks=storage?new DurableTaskService(storage,execute):new TaskService(execute);
 return createServer(async(req,res)=>{
  const send=(status:number,body:unknown,type='application/json')=>{res.writeHead(status,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'"});res.end(type==='application/json'?JSON.stringify(body):body as string|Buffer);};
  try {
   if(req.url?.startsWith('/v1/')) {
    const principal=resolveIdentity(req.headers.authorization);if(!principal)return send(401,{error:'Unauthorized'});
    if(req.method==='POST'&&req.url==='/v1/tasks') {
     if(!requestAllowed(req,res,['tasks:write']))return;
     if(!rateAllowed(req.socket.remoteAddress??'unknown')){req.resume();return send(429,{error:'Rate limit exceeded'});}
     if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON required'});
     let body='';for await(const chunk of req){body+=chunk.toString();if(Buffer.byteLength(body)>16384)return send(413,{error:'Payload too large'});}
     let payload:unknown;try{payload=JSON.parse(body);}catch{return send(400,{error:'Invalid JSON'});}
     const key=req.headers['idempotency-key'];const operation=await tasks.submit(principal,typeof key==='string'?key:undefined,payload);
     return send(202,{operation_id:operation.operation_id,task_id:operation.task_id,state:operation.state,execution_contract:operation.execution_contract});
    }
    const match=req.url.match(/^\/v1\/(?:operations|tasks)\/([a-zA-Z0-9-]+)$/);
    if(req.method==='GET'&&match)return send(200,await tasks.get(principal,match[1]));
    return send(404,{error:'Not found'});
   }
   if(req.method==='GET'&&req.url==='/health')return send(200,{status:'ok',mode:'local-synthetic'});
   if(req.method==='POST'&&req.url==='/api/scenario') {
    if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON required'});
    if(!requestAllowed(req,res,['execution:scenario']))return;
    return await executeBounded(req,res,()=>runScenario());
   }
   if(req.method==='POST'&&req.url==='/api/demo') {
    if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON required'});
    const allowed=requestAllowed(req,res,['execution:demo']);if(!allowed)return;
    const principal=typeof allowed==='object'?allowed:null;
    return await executeBounded(req,res,()=>runDemo({storage,access:principal?{tenant:principal.tenant,collective:principal.collective}:undefined}));
   }
   const assets:Record<string,[string,string]>={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/report.js':['report.js','text/javascript; charset=utf-8'],'/fixture.js':['fixture.js','text/javascript; charset=utf-8'],'/mode.js':['mode.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8'],'/social-preview.png':['social-preview.png','image/png']};
   if(req.method==='GET'&&req.url!==undefined&&Object.hasOwn(assets,req.url)) {
    const [file,type]=assets[req.url];
    const content=await readFile(new URL(file.endsWith('.js')?'../dist/web/'+file:'../web/'+file,import.meta.url));
    return send(200,req.url==='/'?htmlForMode(content.toString(),process.env.COLLECTIVE_MODE??'local'):content,type);
   }
   send(404,{error:'Not found'});
  } catch(error) {if(error instanceof TaskError)send(error.status,{error:error.message});else send(500,{error:'Run failed'});}
 });
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
 const port=Number(process.env.PORT??3000),host=process.env.HOST??'127.0.0.1';
 const pool=process.env.DATABASE_URL?new Pool({connectionString:process.env.DATABASE_URL}):undefined;
 const credentials=process.env.AUTH_CONFIG_PATH?parseCredentials(JSON.parse(await readFile(process.env.AUTH_CONFIG_PATH,'utf8'))):[];
 assertBindAllowed(host,credentials,process.env.TRUSTED_ORIGIN);
 const app=createApp({storage:pool?new MemoryStorage(pool):undefined,credentials,executionRequired:!isLoopback(host),trustedOrigin:process.env.TRUSTED_ORIGIN});
 if(pool)app.once('close',()=>{void pool.end();});
 app.listen(port,host,()=>console.log(`Collective listening on http://${host}:${port}`));
}
