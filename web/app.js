let report;
const byId=id=>document.getElementById(id);
const text=(tag,value)=>{const node=document.createElement(tag);node.textContent=value;return node;};
byId('run').addEventListener('click',async()=>{
 byId('run').disabled=true;byId('status').textContent='Executing and verifying';
 try {
  const response=await fetch('/api/demo',{method:'POST',headers:{'content-type':'application/json'},body:'{}'});
  if(!response.ok)throw Error('The run failed, retry after checking the server');
  report=await response.json();
  byId('run-id').textContent=report.run_id;
  byId('agents').replaceChildren(...report.agents.map(agent=>{
   const card=document.createElement('article');
   card.append(text('h3',`Agent ${agent.agent}`),text('p',agent.verification.passed?'Verified':'Failed'),text('strong',`${agent.records.length} records`),text('p',`${agent.dataset_size} source records · ${agent.trace.calls} connector calls · ${agent.duration_ms} ms`));
   const details=document.createElement('details');details.append(text('summary','Inspect result'),text('pre',JSON.stringify(agent.records,null,2)));card.append(details);return card;
  }));
  byId('checks').replaceChildren(...Object.entries(report.checks).map(([name,passed])=>text('p',`${name}: ${passed?'PASS':'FAIL'}`)));
  byId('raw').textContent=JSON.stringify(report,null,2);
  byId('status').textContent='Run complete · Synthetic evidence · No payment attempted';byId('export').disabled=false;
 }catch(error){byId('status').textContent=error.message;}finally{byId('run').disabled=false;}
});
byId('export').addEventListener('click',()=>{
 const url=URL.createObjectURL(new Blob([JSON.stringify(report,null,2)],{type:'application/json'}));
 const a=document.createElement('a');a.href=url;a.download=`collective-${report.run_id}.json`;a.click();URL.revokeObjectURL(url);
});
