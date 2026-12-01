/** Synthetic, snapshot-stable inventory connector used by the public demo. */
export function createInventoryFixture({version='v1',items=defaultItems(),pageSize=2}={}) {
  if(!Array.isArray(items)||!Number.isInteger(pageSize)||pageSize<1) throw new TypeError('Invalid fixture');
  const rows=structuredClone(items);
  return Object.freeze({version, async list({cursor=null,limit=pageSize}={}) {
    if(!Number.isInteger(limit)||limit<1||limit>100) throw new TypeError('Invalid limit');
    const offset=cursor===null?0:Number(Buffer.from(cursor,'base64url').toString());
    if(!Number.isInteger(offset)||offset<0||offset>rows.length) throw new TypeError('Invalid cursor');
    const data=rows.slice(offset,offset+limit), next=offset+data.length;
    return {data,next_cursor:next<rows.length?Buffer.from(String(next)).toString('base64url'):null,version};
  }});
}
function defaultItems(){return [{id:'a1',category:'fire',value:12},{id:'b2',category:'water',value:7},{id:'c3',category:'fire',value:19},{id:'d4',category:'earth',value:4},{id:'e5',category:'fire',value:15}];}
const MISSING=Symbol('missing');
const own=(o,k)=>o!=null&&Object.hasOwn(o,k);
function resolve(path,ctx){if(!Array.isArray(path)||!path.length)throw Error('ref path required');let v=ctx[path[0]];for(const k of path.slice(1)){if(!own(v,k))return MISSING;v=v[k];}return v;}
function value(expr,ctx){if(expr&&typeof expr==='object'&&!Array.isArray(expr)){if(Object.hasOwn(expr,'ref'))return resolve(expr.ref,ctx);if(Object.hasOwn(expr,'literal'))return structuredClone(expr.literal);if(Object.hasOwn(expr,'object'))return Object.fromEntries(Object.entries(expr.object).map(([k,v])=>[k,value(v,ctx)]));throw Error('Unknown expression');}return expr;}
export function evaluate(expr,ctx={}){
 if(expr===null||typeof expr!=='object'||Array.isArray(expr))return Boolean(expr);
 if('exists'in expr)return value(expr.exists,ctx)!==MISSING;
 if('eq'in expr||'neq'in expr){const op='eq'in expr?'eq':'neq', pair=expr[op];if(!Array.isArray(pair)||pair.length!==2)throw Error('comparison expects two operands');const [a,b]=pair.map(x=>value(x,ctx));if(a===MISSING||b===MISSING)throw Error('Missing used in comparison');return op==='eq'?JSON.stringify(a)===JSON.stringify(b):JSON.stringify(a)!==JSON.stringify(b);}
 if('all'in expr)return expr.all.every(x=>evaluate(x,ctx)); if('any'in expr)return expr.any.some(x=>evaluate(x,ctx));
 if('range'in expr){const [v,min,max]=expr.range.map(x=>value(x,ctx));return typeof v==='number'&&v>=min&&v<=max;}
 throw Error('Unknown predicate');
}
function inspect(steps,registry,cap,depth=0){
 if(depth>cap.maxDepth||!Array.isArray(steps)||!steps.length)throw Error('Invalid/deep AST');
 let calls=0,count=0;
 for(const [index,s] of steps.entries()){
  count++;
  if(!s||typeof s!=='object'||!['set','call','append','repeat_until','assert','return'].includes(s.op))throw Error('Unknown DSL operation');
  if(s.op==='call'){
   if(typeof s.operation_id!=='string'||!Object.hasOwn(registry,s.operation_id)||typeof registry[s.operation_id]!=='function')throw Error('Operation not allowlisted');
   if(typeof s.save_as!=='string'||!s.save_as)throw Error('call.save_as required');
   calls++;
  }
  if(['set','append'].includes(s.op)&&(typeof s.name!=='string'||!s.name))throw Error('State name required');
  if(s.op==='return'&&(depth!==0||index!==steps.length-1))throw Error('Return must be the final top-level step');
  if(s.op==='repeat_until'){
   if(!Number.isSafeInteger(s.max_iterations)||s.max_iterations<1)throw Error('repeat_until requires bounded max_iterations');
   const x=inspect(s.steps,registry,cap,depth+1);calls+=x.calls*s.max_iterations;count+=x.count*s.max_iterations;
  }
  if(!Number.isSafeInteger(calls)||!Number.isSafeInteger(count))throw Error('Static budget overflow');
 }
 return {calls,count};
}
function validateData(v,cap,depth=0){
 if(depth>32)throw Error('Data nesting limit exceeded');
 if(v===null||typeof v==='string'||typeof v==='boolean')return;
 if(typeof v==='number'&&Number.isFinite(v))return;
 if(typeof v!=='object')throw Error('Missing or non-JSON data');
 if(Array.isArray(v)&&v.length>cap.maxItems)throw Error('Connector output item budget exceeded');
 for(const x of Object.values(v))validateData(x,cap,depth+1);
}
/** Run the allowlisted data DSL. Operations: set/call/append/repeat_until/assert/return. */
export async function executeProcedure({capsule,input={},registry={},limits={}}={}){
 const cap={maxToolCalls:1000,maxSteps:1000,maxItems:1000,maxBytes:1_048_576,maxDepth:8,...limits};
 for(const limit of Object.values(cap))if(!Number.isSafeInteger(limit)||limit<1)throw new RangeError('Limits must be positive finite integers');
 const size=Buffer.byteLength(JSON.stringify(capsule));if(size>cap.maxBytes)throw new RangeError('Capsule too large');
 const plan=inspect(capsule?.steps,registry,cap);if(plan.calls>cap.maxToolCalls)throw new RangeError('Static tool-call budget exceeded');if(plan.count>cap.maxSteps)throw new RangeError('Static step budget exceeded');
 input=structuredClone(input);const state=Object.create(null),results=Object.create(null),trace={calls:0,steps:0};let returned;
 const ctx=()=>({input,state,results});
 async function run(steps){for(const s of steps){if(++trace.steps>cap.maxSteps)throw new RangeError('Step budget exceeded');switch(s.op){case'set':{const v=value(s.value,ctx());if(v===MISSING)throw Error('Missing set value');state[s.name]=structuredClone(v);break;}case'call':{if(typeof s.operation_id!=='string'||!Object.hasOwn(registry,s.operation_id))throw Error('Operation not allowlisted');if(!s.save_as)throw Error('call.save_as required');const params=value(s.params??{literal:{}},ctx());validateData(params,cap);if(trace.calls>=cap.maxToolCalls)throw Error('Tool-call budget exceeded');trace.calls++;const output=await registry[s.operation_id](params);validateData(output,cap);if(Buffer.byteLength(JSON.stringify(output))>cap.maxBytes)throw new RangeError('Connector output byte budget exceeded');if(Array.isArray(output)&&output.length>cap.maxItems)throw new RangeError('Connector output item budget exceeded');results[s.save_as]=structuredClone(output);break;}case'append':{const target=resolve(['state',s.name],ctx()),items=value(s.value,ctx());if(!Array.isArray(target)||!Array.isArray(items))throw TypeError('append requires arrays');if(target.length+items.length>Math.min(cap.maxItems,s.max_items??cap.maxItems))throw RangeError('Item budget exceeded');target.push(...structuredClone(items));break;}case'repeat_until':{let done=false;for(let i=0;i<s.max_iterations;i++){await run(s.steps);if(evaluate(s.until,ctx())){done=true;break;}}if(!done)throw Error('repeat_until exhausted');break;}case'assert':if(!evaluate(s.test,ctx()))throw Error(s.message??'Assertion failed');break;case'return':returned=value(s.value,ctx());if(returned===MISSING)throw Error('Missing return value');break;}}}
 await run(capsule.steps);if(returned===undefined)throw Error('Procedure did not return');return {result:returned,trace};
}
export function inventoryProcedure(maxPages=50) {
 return {steps:[
  {op:'set',name:'cursor',value:{literal:null}},
  {op:'set',name:'rows',value:{literal:[]}},
  {op:'repeat_until',max_iterations:maxPages,steps:[
   {op:'call',operation_id:'inventory.list',params:{object:{cursor:{ref:['state','cursor']}}},save_as:'page'},
   {op:'append',name:'rows',value:{ref:['results','page','data']}},
   {op:'set',name:'cursor',value:{ref:['results','page','next_cursor']}}
  ],until:{eq:[{ref:['state','cursor']},{literal:null}]}},
  {op:'call',operation_id:'inventory.filter',params:{object:{rows:{ref:['state','rows']},category:{ref:['input','category']}}},save_as:'selected'},
  {op:'return',value:{ref:['results','selected']}}
 ]};
}
export function inventoryRegistry(api) {
 return {'inventory.list':p=>api.list(p),'inventory.filter':({rows,category})=>rows.filter(r=>r.category===category)};
}
export async function executeInventoryProcedure({api,category,maxPages=50,maxToolCalls=100}={}) {
 if(!api)throw TypeError('api required');
 return executeProcedure({input:{category},limits:{maxToolCalls},capsule:inventoryProcedure(maxPages),registry:inventoryRegistry(api)});
}
/** Independent full-record checker; rejects duplicate or altered records. */
export function verifyInventoryResult({result,sourceItems,category}={}){if(!Array.isArray(sourceItems)||!Array.isArray(result?.records))return{passed:false,reason:'invalid-input'};const expected=sourceItems.filter(x=>x.category===category),actual=result.records;const norm=a=>JSON.stringify([...a].sort((x,y)=>String(x.id).localeCompare(String(y.id))));const passed=new Set(actual.map(x=>x.id)).size===actual.length&&norm(expected)===norm(actual)&&result.category===category;return{passed,expectedCount:expected.length,actualCount:actual.length,reason:passed?null:'incomplete-or-incorrect'};}
