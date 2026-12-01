import {createHash} from 'node:crypto';
export type Json = null | boolean | number | string | Json[] | {[key:string]:Json};
export type Expression = Json;
export interface Step {op:'set'|'call'|'append'|'repeat_until'|'assert'|'return';name?:string;value?:Expression;operation_id?:string;params?:Expression;save_as?:string;max_items?:number;max_iterations?:number;steps?:Step[];until?:Expression;test?:Expression;message?:string}
export interface Procedure {steps:Step[]}
export interface Limits {maxToolCalls:number;maxSteps:number;maxItems:number;maxBytes:number;maxDepth:number}
export type Registry = Record<string,(params:Json)=>Json|Promise<Json>>;
export interface InventoryRow {id:string;category:string;value?:number}
export interface InventoryPage {data:InventoryRow[];next_cursor:string|null;version:string}
export interface InventoryApi {version?:string;list(params?:{cursor?:string|null;limit?:number}):Promise<InventoryPage>}
// Structured, observable actions emitted while a procedure runs. Events carry digests and bounded copies only.
export type RunEvent=
 |{type:'step_started';seq:number;op:Step['op'];path:number[];iteration:number|null}
 |{type:'call';seq:number;path:number[];operation_id:string;save_as:string;params_digest:string;params:Json|null;params_truncated:boolean;result_digest:string;result_size:number;result:Json;duration_ms:number}
 |{type:'call_failed';seq:number;path:number[];operation_id:string;params_digest:string;error:string;duration_ms:number}
 |{type:'assertion';seq:number;path:number[];passed:boolean;message:string|null}
 |{type:'loop';seq:number;path:number[];iterations:number;max_iterations:number;exhausted:boolean}
 |{type:'outcome';seq:number;ok:true;result_digest:string;calls:number;steps:number}
 |{type:'outcome';seq:number;ok:false;error:string};
export type RunEventListener=(event:RunEvent)=>void;
type EventBody=RunEvent extends infer E?E extends RunEvent?Omit<E,'seq'>:never:never;
type Emit=(event:EventBody)=>void;
const EVENT_PARAMS_BYTES=4096,EVENT_TEXT_CHARS=300;
export function canonicalJson(v:Json):string{
 if(Array.isArray(v))return `[${v.map(canonicalJson).join(',')}]`;
 if(v!==null&&typeof v==='object')return `{${Object.keys(v).sort().map(k=>`${JSON.stringify(k)}:${canonicalJson(v[k])}`).join(',')}}`;
 return JSON.stringify(v);
}
export const jsonDigest=(v:Json):string=>createHash('sha256').update(canonicalJson(v)).digest('hex');
function makeEmitter(listener:RunEventListener|undefined):Emit|undefined{
 if(listener===undefined)return undefined;
 let seq=0;
 return event=>{
  // A faulty observer must never change what the procedure does.
  try{
   const out:unknown=listener({...event,seq:seq++}as RunEvent);
   if(out&&typeof (out as Promise<unknown>).then==='function')(out as Promise<unknown>).then(undefined,()=>undefined);
  }catch{}
 };
}
const MISSING=Symbol('missing');
type Value=Json|typeof MISSING;
type Context=Record<string,Json>;
const object=(v:unknown):v is Record<string,Json>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function assertJson(v:unknown,depth=0):asserts v is Json {
 if(depth>32)throw Error('Data nesting limit exceeded');
 if(v===null||typeof v==='string'||typeof v==='boolean'||(typeof v==='number'&&Number.isFinite(v)))return;
 if(typeof v!=='object')throw Error('Missing or non-JSON data');
 if(!Array.isArray(v)){const proto=Object.getPrototypeOf(v);if(proto!==Object.prototype&&proto!==null)throw Error('Missing or non-JSON data');}
 for(const x of Object.values(v))assertJson(x,depth+1);
}
function resolve(path:Json,ctx:Context):Value {
 if(!Array.isArray(path)||!path.length)throw Error('ref path required');
 let current:unknown=ctx;
 for(const key of path){if((typeof key!=='string'&&typeof key!=='number')||current===null||typeof current!=='object'||!Object.hasOwn(current,key))return MISSING;current=(current as Record<string,unknown>)[key];}
 assertJson(current);return current;
}
function value(expr:Expression|undefined,ctx:Context):Value {
 if(object(expr)){
  if(Object.hasOwn(expr,'ref'))return resolve(expr.ref,ctx);
  if(Object.hasOwn(expr,'literal'))return structuredClone(expr.literal);
  if(object(expr.object)){const result:Record<string,Json>={};for(const [k,v]of Object.entries(expr.object)){const resolved=value(v,ctx);if(resolved===MISSING)throw Error('Missing object value');Object.defineProperty(result,k,{value:resolved,enumerable:true,writable:true,configurable:true});}return result;}
  throw Error('Unknown expression');
 }
 assertJson(expr);return expr;
}
export function evaluate(expr:Expression|undefined,ctx:Context={}):boolean {
 if(!object(expr))return Boolean(expr);
 if('exists'in expr)return value(expr.exists,ctx)!==MISSING;
 for(const op of ['eq','neq']as const)if(op in expr){const pair=expr[op];if(!Array.isArray(pair)||pair.length!==2)throw Error('Comparison expects two operands');const a=value(pair[0],ctx),b=value(pair[1],ctx);if(a===MISSING||b===MISSING)throw Error('Missing used in comparison');return op==='eq'?JSON.stringify(a)===JSON.stringify(b):JSON.stringify(a)!==JSON.stringify(b);}
 if(Array.isArray(expr.all))return expr.all.every(x=>evaluate(x,ctx));
 if(Array.isArray(expr.any))return expr.any.some(x=>evaluate(x,ctx));
 if(Array.isArray(expr.range)&&expr.range.length===3){const [v,min,max]=expr.range.map(x=>value(x,ctx));return typeof v==='number'&&typeof min==='number'&&typeof max==='number'&&v>=min&&v<=max;}
 throw Error('Unknown predicate');
}
const RESERVED_KEYS=['__proto__','constructor','prototype'];
// Literals are data and may contain any key; only object-expression keys become keys of a built value.
function checkExpression(expr:Json|undefined):void{
 if(Array.isArray(expr)){expr.forEach(checkExpression);return;}
 if(!object(expr)||Object.hasOwn(expr,'literal'))return;
 if(object(expr.object))for(const key of Object.keys(expr.object))if(RESERVED_KEYS.includes(key))throw Error('Reserved object key');
 Object.values(expr).forEach(checkExpression);
}
function validateExpression(expr: Json, depth = 0): void {
 if (depth > 32) throw Error('Expression nesting limit exceeded');
 if (expr === null || typeof expr !== 'object' || Array.isArray(expr)) return;
 const keys = Object.keys(expr);
 if (keys.length !== 1) throw Error('Expression must have exactly one wrapper');
 const [wrapper] = keys, value = expr[wrapper];
 if (wrapper === 'literal') return;
 if (wrapper === 'ref') {
  if (!Array.isArray(value) || value.length === 0 || !['input','state','results'].includes(String(value[0])) || value.some(x => typeof x !== 'string' && typeof x !== 'number')) throw Error('ref path required');
  return;
 }
 if (wrapper === 'object') {
  if (!object(value)) throw Error('object expression must be an object');
  for (const child of Object.values(value)) validateExpression(child, depth + 1);
  return;
 }
 throw Error(`Unknown expression wrapper: ${wrapper}`);
}
function validatePredicate(predicate: Json, depth = 0): void {
 if (depth > 32) throw Error('Invalid predicate depth');
 if (!object(predicate)) return;
 if (Object.keys(predicate).length !== 1) throw Error('Invalid predicate');
 const [operator] = Object.keys(predicate), operand = predicate[operator];
 if (operator === 'exists') { validateExpression(operand, depth + 1); return; }
 if (operator === 'eq' || operator === 'neq') {
  if (!Array.isArray(operand) || operand.length !== 2) throw Error('Comparison expects two operands');
  operand.forEach(x => validateExpression(x, depth + 1)); return;
 }
 if (operator === 'all' || operator === 'any') {
  if (!Array.isArray(operand)) throw Error(`${operator} expects an array`);
  operand.forEach(x => validatePredicate(x, depth + 1)); return;
 }
 if (operator === 'range') {
  if (!Array.isArray(operand) || operand.length !== 3) throw Error('range expects three operands');
  operand.forEach(x => validateExpression(x, depth + 1)); return;
 }
 throw Error(`Unknown predicate: ${operator}`);
}
export function assertProcedure(input:unknown):asserts input is Procedure {
 assertJson(input);
 if(!object(input)||!Array.isArray(input.steps))throw Error('Procedure steps required');
 function check(steps:Json[],depth:number){if(depth>8||!steps.length)throw Error('Invalid/deep AST');for(const s of steps){if(!object(s)||typeof s.op!=='string'||!['set','call','append','repeat_until','assert','return'].includes(String(s.op)))throw Error('Unknown DSL operation');for(const field of [s.value,s.params,s.test,s.until])checkExpression(field);
 if(['set','append'].includes(s.op)&&(typeof s.name!=='string'||!s.name))throw Error('State name required');
 if(s.op==='call'&&(typeof s.save_as!=='string'||!s.save_as))throw Error('call.save_as required');
 if(s.op==='append'&&s.max_items!==undefined&&(!Number.isSafeInteger(s.max_items)||Number(s.max_items)<1))throw Error('Positive append.max_items required');
 if(['set','append','return'].includes(s.op)){if(!Object.hasOwn(s,'value'))throw Error('Step value required');validateExpression(s.value);}
 if(s.op==='call'&&Object.hasOwn(s,'params'))validateExpression(s.params);
 if(s.op==='assert'){if(!Object.hasOwn(s,'test'))throw Error('assert.test required');validatePredicate(s.test);}
 if(s.op==='repeat_until'){if(!Object.hasOwn(s,'until'))throw Error('repeat_until.until required');validatePredicate(s.until);}
 if(s.op==='repeat_until'){if(!Array.isArray(s.steps)||!Number.isSafeInteger(s.max_iterations)||Number(s.max_iterations)<1)throw Error('Bounded loop required');check(s.steps,depth+1);}}}
 check(input.steps,0);
}
function inspect(steps:Step[],registry:Registry,limits:Limits,depth=0):{calls:number;count:number}{
 if(depth>limits.maxDepth)throw Error('Invalid/deep AST');let calls=0,count=0;
 for(const [index,s]of steps.entries()){
  count++;
  if(s.op==='call'){if(typeof s.operation_id!=='string'||!s.operation_id||!Object.hasOwn(registry,s.operation_id)||typeof registry[s.operation_id]!=='function')throw Error(`Operation not allowlisted: ${typeof s.operation_id==='string'?s.operation_id:'invalid operation id'}`);if(!s.save_as)throw Error('call.save_as required');calls++;}
  if(['set','append'].includes(s.op)&&!s.name)throw Error('State name required');
  if(s.op==='return'&&(depth!==0||index!==steps.length-1))throw Error('Return must be the final top-level step');
  if(s.op==='repeat_until'){const nested=inspect(s.steps!,registry,limits,depth+1);calls+=nested.calls*s.max_iterations!;count+=nested.count*s.max_iterations!;}
  if(!Number.isSafeInteger(calls)||!Number.isSafeInteger(count))throw Error('Static budget overflow');
 }
 return {calls,count};
}
export async function executeProcedure({capsule,input={},registry={},limits={},onEvent}:{capsule:unknown;input?:Json;registry?:Registry;limits?:Partial<Limits>;onEvent?:RunEventListener}) {
 const emit=makeEmitter(onEvent);
 try{
  const out=await execute({capsule,input,registry,limits},emit);
  emit?.({type:'outcome',ok:true,result_digest:jsonDigest(out.result),calls:out.trace.calls,steps:out.trace.steps});
  return out;
 }catch(error){
  emit?.({type:'outcome',ok:false,error:String(error instanceof Error?error.message:error).slice(0,EVENT_TEXT_CHARS)});
  throw error;
 }
}
async function execute({capsule,input,registry,limits}:{capsule:unknown;input:Json;registry:Registry;limits:Partial<Limits>},emit:Emit|undefined) {
 const cap:Limits={maxToolCalls:1000,maxSteps:1000,maxItems:1000,maxBytes:1048576,maxDepth:8,...limits};
 for(const limit of Object.values(cap))if(!Number.isSafeInteger(limit)||limit<1)throw Error('Limits must be positive finite integers');
 assertProcedure(capsule);
 if(Buffer.byteLength(JSON.stringify(capsule))>cap.maxBytes)throw Error('Capsule too large');
 const plan=inspect(capsule.steps,registry,cap);
 if(plan.calls>cap.maxToolCalls)throw Error('Static tool-call budget exceeded');if(plan.count>cap.maxSteps)throw Error('Static step budget exceeded');
 const state:Record<string,Json>=Object.create(null),results:Record<string,Json>=Object.create(null),trace={calls:0,steps:0};
 const ctx:Context={input:structuredClone(input),state,results};let returned:Value|undefined;
 const bounded=(v:unknown):Json=>{assertJson(v);const visit=(x:Json)=>{if(Array.isArray(x)&&x.length>cap.maxItems)throw Error('Connector output item budget exceeded');if(x&&typeof x==='object')Object.values(x).forEach(visit);};visit(v);if(Buffer.byteLength(JSON.stringify(v))>cap.maxBytes)throw Error('Connector output byte budget exceeded');return structuredClone(v);};
 async function run(steps:Step[],path:number[]=[],iteration:number|null=null):Promise<void>{for(const [index,s] of steps.entries()){const here=[...path,index],stepPath=`steps[${here.join('].steps[')}]`;if(++trace.steps>cap.maxSteps)throw Error('Step budget exceeded');emit?.({type:'step_started',op:s.op,path:here,iteration});try{switch(s.op){
  case 'set':{const v=value(s.value,ctx);if(v===MISSING)throw Error('Missing set value');state[s.name!]=bounded(v);break;}
  case 'call':{
   const params=bounded(value(s.params??{literal:{}},ctx));
   if(trace.calls>=cap.maxToolCalls)throw Error('Tool-call budget exceeded');
   trace.calls++;
   // Digest and copy before the call: the connector receives the live params object.
   const paramsDigest=emit?jsonDigest(params):'',paramsText=emit?canonicalJson(params):'',started=performance.now();
   let output:Json;
   try{output=bounded(await registry[s.operation_id!](params));}
   catch(error){emit?.({type:'call_failed',path:here,operation_id:s.operation_id!,params_digest:paramsDigest,error:String(error instanceof Error?error.message:error).slice(0,EVENT_TEXT_CHARS),duration_ms:performance.now()-started});throw error;}
   results[s.save_as!]=output;
   if(emit){
    const small=Buffer.byteLength(paramsText)<=EVENT_PARAMS_BYTES,text=canonicalJson(output);
    emit({type:'call',path:here,operation_id:s.operation_id!,save_as:s.save_as!,params_digest:paramsDigest,params:small?JSON.parse(paramsText):null,params_truncated:!small,result_digest:jsonDigest(output),result_size:Buffer.byteLength(text),result:JSON.parse(text),duration_ms:performance.now()-started});
   }
   break;
  }
  case 'append':{const target=state[s.name!],items=value(s.value,ctx);if(!Array.isArray(target))throw Error('append requires arrays: target state array is not initialized');if(!Array.isArray(items))throw Error('append requires arrays: supplied value is not an array');if(target.length+items.length>Math.min(cap.maxItems,s.max_items??cap.maxItems))throw Error('Item budget exceeded');target.push(...structuredClone(items));break;}
  case 'repeat_until':{
   let done=false,iterations=0;
   for(let i=0;i<s.max_iterations!;i++){await run(s.steps!,here,i);iterations=i+1;if(evaluate(s.until,ctx)){done=true;break;}}
   emit?.({type:'loop',path:here,iterations,max_iterations:s.max_iterations!,exhausted:!done});
   if(!done)throw Error('repeat_until exhausted');break;
  }
  case 'assert':{
   const passed=evaluate(s.test,ctx);
   emit?.({type:'assertion',path:here,passed,message:typeof s.message==='string'?s.message.slice(0,EVENT_TEXT_CHARS):null});
   if(!passed)throw Error(s.message??'Assertion failed');break;
  }
  case 'return':returned=value(s.value,ctx);if(returned===MISSING)throw Error('Missing return value');break;
 }}catch(error){const detail=error instanceof Error?error.message:'Unknown execution error';const target=s.name?` name=${s.name}`:s.save_as?` save_as=${s.save_as}`:'';throw new Error(`${detail} (step ${stepPath} op=${s.op}${target})`,{cause:error});}}}
 await run(capsule.steps);if(returned===undefined||returned===MISSING)throw Error('Procedure did not return');return {result:returned,trace};
}
export function createInventoryFixture({version='v1',items=[{id:'a1',category:'fire',value:12},{id:'b2',category:'water',value:7},{id:'c3',category:'fire',value:19},{id:'d4',category:'earth',value:4},{id:'e5',category:'fire',value:15}],pageSize=2}:{version?:string;items?:InventoryRow[];pageSize?:number}={}):InventoryApi {
 if(!Array.isArray(items)||!Number.isInteger(pageSize)||pageSize<1)throw Error('Invalid fixture');const rows=structuredClone(items);
 return {version,async list({cursor=null,limit=pageSize}={}){if(!Number.isInteger(limit)||limit<1||limit>100)throw Error('Invalid limit');const offset=cursor===null?0:Number(Buffer.from(cursor,'base64url').toString());if(!Number.isInteger(offset)||offset<0||offset>rows.length)throw Error('Invalid cursor');const data=rows.slice(offset,offset+limit),next=offset+data.length;return {data,next_cursor:next<rows.length?Buffer.from(String(next)).toString('base64url'):null,version};}};
}
export function inventoryRegistry(api:InventoryApi):Registry{return {
 'inventory.list':async p=>{if(!object(p)||(p.cursor!==null&&p.cursor!==undefined&&typeof p.cursor!=='string'))throw Error('Invalid cursor');const result=await api.list({cursor:p.cursor});assertJson(result);return result;},
 'inventory.filter':p=>{if(!object(p)||!Array.isArray(p.rows)||typeof p.category!=='string')throw Error('Invalid filter');return p.rows.filter(r=>object(r)&&r.category===p.category);}
};}
export function inventoryProcedure(maxPages=50):Procedure{return {steps:[{op:'set',name:'cursor',value:{literal:null}},{op:'set',name:'rows',value:{literal:[]}},{op:'repeat_until',max_iterations:maxPages,steps:[{op:'call',operation_id:'inventory.list',params:{object:{cursor:{ref:['state','cursor']}}},save_as:'page'},{op:'append',name:'rows',value:{ref:['results','page','data']}},{op:'set',name:'cursor',value:{ref:['results','page','next_cursor']}}],until:{eq:[{ref:['state','cursor']},{literal:null}]}},{op:'call',operation_id:'inventory.filter',params:{object:{rows:{ref:['state','rows']},category:{ref:['input','category']}}},save_as:'selected'},{op:'return',value:{ref:['results','selected']}}]};}
export async function executeInventoryProcedure({api,category,maxPages=50,maxToolCalls=100}:{api:InventoryApi;category:string;maxPages?:number;maxToolCalls?:number}){return executeProcedure({capsule:inventoryProcedure(maxPages),input:{category},registry:inventoryRegistry(api),limits:{maxToolCalls}});}
export function verifyInventoryResult({result,sourceItems,category}:{result:unknown;sourceItems:InventoryRow[];category:string}) {
 if(!object(result)||!Array.isArray(result.records)||!Array.isArray(sourceItems))return {passed:false,reason:'invalid-input'};
 const expected=sourceItems.filter(x=>x.category===category),actual=result.records;
 if(!actual.every(x=>object(x)&&typeof x.id==='string'))return {passed:false,reason:'invalid-records'};
 const records=actual as Array<Record<string,Json>&{id:string}>;
 const norm=(a:Array<{id:string}>)=>JSON.stringify([...a].sort((x,y)=>x.id.localeCompare(y.id)));
 const passed=new Set(records.map(x=>x.id)).size===records.length&&norm(expected)===norm(records)&&result.category===category;
 return {passed,expectedCount:expected.length,actualCount:records.length,reason:passed?null:'incomplete-or-incorrect'};
}
