import {DurableTaskService} from './durable-tasks.mts';
import type {Principal} from './identity.mts';
import {identityResolver,parseCredentials,type Credential} from './identity.mts';
import {TaskService,TaskError} from './tasks.mts';
import {Pool} from 'pg';
import {MemoryStorage} from './storage.mts';
import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {runDemo} from './demo.mts';
import {runScenario} from './scenario.mts';

function htmlForMode(html: string, value: string | undefined): string {
 const mode=value==='live'||value==='viewer'||value==='local'?value:'viewer';
 return html.replace('</head>',`<meta name="collective-mode" content="${mode}"></head>`);
}

export function createApp({storage,credentials=[]}:{storage?:MemoryStorage;credentials?:Credential[]}={}) {
 const resolveIdentity=identityResolver(credentials);
 const execute=(principal:Principal)=>runDemo({storage,access:{tenant:principal.tenant,collective:principal.collective}});
 const tasks=storage?new DurableTaskService(storage,execute):new TaskService(execute);
 return createServer(async(req,res)=>{
  const send=(status:number,body:unknown,type='application/json')=>{res.writeHead(status,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'"});res.end(type==='application/json'?JSON.stringify(body):body as string|Buffer);};
  try {
   if(req.url?.startsWith('/v1/')) {
    const principal=resolveIdentity(req.headers.authorization);if(!principal)return send(401,{error:'Unauthorized'});
    if(req.method==='POST'&&req.url==='/v1/tasks') {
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
    if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)return send(403,{error:'Origin rejected'});
    if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON required'});
    return send(200,await runScenario());
   }
   if(req.method==='POST'&&req.url==='/api/demo') {
    if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)return send(403,{error:'Origin rejected'});
    if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON required'});
    return send(200,await runDemo({storage}));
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
 const app=createApp({storage:pool?new MemoryStorage(pool):undefined,credentials});
 if(pool)app.once('close',()=>{void pool.end();});
 app.listen(port,host,()=>console.log(`Collective listening on http://${host}:${port}`));
}
