import {createServer} from 'node:http';
import {readFile} from 'node:fs/promises';
import {fileURLToPath} from 'node:url';
import {runDemo} from './demo.mts';

export function createApp() {
 return createServer(async(req,res)=>{
  const send=(status:number,body:unknown,type='application/json')=>{res.writeHead(status,{'content-type':type,'cache-control':'no-store','x-content-type-options':'nosniff','content-security-policy':"default-src 'self'; style-src 'self'; script-src 'self'; frame-ancestors 'none'"});res.end(type==='application/json'?JSON.stringify(body):body as string|Buffer);};
  try {
   if(req.method==='GET'&&req.url==='/health')return send(200,{status:'ok',mode:'local-synthetic'});
   if(req.method==='POST'&&req.url==='/api/demo') {
    if(req.headers.origin&&new URL(req.headers.origin).host!==req.headers.host)return send(403,{error:'Origin rejected'});
    if(req.headers['content-type']!=='application/json')return send(415,{error:'JSON required'});
    return send(200,await runDemo());
   }
   const assets:Record<string,[string,string]>={'/':['index.html','text/html; charset=utf-8'],'/app.js':['app.js','text/javascript; charset=utf-8'],'/style.css':['style.css','text/css; charset=utf-8']};
   if(req.method==='GET'&&req.url!==undefined&&Object.hasOwn(assets,req.url)) {
    const [file,type]=assets[req.url];return send(200,await readFile(new URL('../web/'+file,import.meta.url)),type);
   }
   send(404,{error:'Not found'});
  } catch {send(500,{error:'Run failed'});}
 });
}
if(process.argv[1]===fileURLToPath(import.meta.url)) {
 const port=Number(process.env.PORT??3000),host=process.env.HOST??'127.0.0.1';
 createApp().listen(port,host,()=>console.log(`Collective listening on http://${host}:${port}`));
}
