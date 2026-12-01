interface AgentResult {agent:string;verification:{passed:boolean};records:unknown[];dataset_size:number;trace:{calls:number};duration_ms:number}
interface Report {run_id:string;agents:AgentResult[];checks:Record<string,boolean>;origin?:string;limitations?:string[]}
const record=(v:unknown):v is Record<string,unknown>=>v!==null&&typeof v==='object'&&!Array.isArray(v);
function parseReport(value:unknown):Report {
 if(!record(value)||typeof value.run_id!=='string'||!Array.isArray(value.agents)||!record(value.checks)||!Object.values(value.checks).every(v=>typeof v==='boolean'))throw Error('Invalid run evidence');
 for(const a of value.agents){if(!record(a)||typeof a.agent!=='string'||!record(a.verification)||typeof a.verification.passed!=='boolean'||!Array.isArray(a.records)||typeof a.dataset_size!=='number'||!record(a.trace)||typeof a.trace.calls!=='number'||typeof a.duration_ms!=='number')throw Error('Invalid agent evidence');}
 if(value.origin!==undefined&&typeof value.origin!=='string')throw Error('Invalid origin');
 if(value.limitations!==undefined&&(!Array.isArray(value.limitations)||!value.limitations.every(v=>typeof v==='string')))throw Error('Invalid limitations');
 return value as unknown as Report;
}
let report:Report|undefined;
const byId=(id:string):HTMLElement=>{const element=document.getElementById(id);if(!element)throw Error('Missing element '+id);return element;};
const button=(id:string):HTMLButtonElement=>{const element=byId(id);if(!(element instanceof HTMLButtonElement))throw Error('Expected button');return element;};
const text=(tag:string,value:string)=>{const node=document.createElement(tag);node.textContent=value;return node;};
function renderReport(report:Report,imported=false){
  byId('run-id').textContent=report.run_id;
  byId('agents').replaceChildren(...report.agents.map(agent=>{
   const card=document.createElement('article');
   card.append(text('h3',`Agent ${agent.agent}`),text('p',agent.verification.passed?(imported?'Reported pass':'Verified'):(imported?'Reported failure':'Failed')),text('strong',`${agent.records.length} records`),text('p',`${agent.dataset_size} source records · ${agent.trace.calls} connector calls · ${agent.duration_ms} ms`));
   const details=document.createElement('details');details.append(text('summary','Inspect result'),text('pre',JSON.stringify(agent.records,null,2)));card.append(details);return card;
  }));
  byId('checks').replaceChildren(...Object.entries(report.checks).map(([name,passed])=>text('p',`${name}: ${imported?'reported ':''}${passed?'PASS':'FAIL'}`)));
  byId('raw').textContent=JSON.stringify(report,null,2);
 byId('origin').textContent=report.origin??'Origin unspecified';
 byId('limitations').replaceChildren(...(report.limitations??['No limitations supplied in this file']).map(value=>text('p',value)));
 button('export').disabled=false;
}
byId('run').addEventListener('click',async()=>{
 button('run').disabled=true;byId('status').textContent='Executing and verifying';
 try {
  const response=await fetch('/api/demo',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  if(!response.ok)throw Error('The run failed, retry after checking the server');
  report=parseReport(await response.json());
  renderReport(report);
  byId('status').textContent='Run complete · Synthetic evidence · No payment attempted';button('export').disabled=false;
 }catch(error){byId('status').textContent=error instanceof Error?error.message:'Run failed';}finally{button('run').disabled=false;}
});
byId('export').addEventListener('click',()=>{
 if(!report)return;
 const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));
 const a=document.createElement('a');a.href=url;a.download=`collective-${report.run_id}.json`;a.click();URL.revokeObjectURL(url);
});

byId('import').addEventListener('change',async event=>{
 const input=event.currentTarget;if(!(input instanceof HTMLInputElement))return;
 const file=input.files?.[0];if(!file)return;
 try {
  if(file.size>2*1024*1024)throw Error('Evidence file exceeds 2 MB');
  const loaded=parseReport(JSON.parse(await file.text()));
  report=loaded;renderReport(loaded,true);
  byId('status').textContent='Imported file · Unverified claims · Run the offline verifier to check signatures and included results';
 }catch(error){byId('status').textContent=error instanceof Error?error.message:'Import failed';}
 input.value='';
});
