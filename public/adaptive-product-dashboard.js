window.AdaptiveProductDashboard=(()=>{
  const root='/admin/adaptive-labor',el=(tag,text,className)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;if(className)node.className=className;return node;};
  const num=value=>value==null?'—':Number(value).toLocaleString(undefined,{maximumFractionDigits:3});
  const hours=seconds=>seconds==null?'—':num(seconds/3600)+' h';
  const amount=(rate,quantity)=>rate&&quantity>0?rate.fixedSeconds+rate.secondsPerUnit*quantity:null;
  const positive=value=>Number.isFinite(value)&&value>0;
  async function api(path,body){const r=await adminFetch(root+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});const value=await r.json().catch(()=>null);if(!r.ok||!value)throw Error(value?.message||'Product labor estimates are unavailable.');return value;}
  function control(type,label,value){const input=el('input');input.type=type;input.setAttribute('aria-label',label);input.value=value??'';if(type==='number'){input.min='0';input.step='any';input.inputMode='decimal';}return input;}
  function label(parent,text,input){const wrap=el('label',text);wrap.append(input);parent.append(wrap);return input;}
  function button(text,handler){const b=el('button',text);b.type='button';b.onclick=handler;return b;}
  function badge(text,kind){const b=el('span',text,'labor-dashboard-badge');b.dataset.status=kind;return b;}
  function drawComparison(host,model,state={mode:'previous',unit:'hours'},preview=false,changedKeys=new Set()){
    const data=model.comparison;if(!data||!positive(model.quantity)){host.hidden=true;host.replaceChildren();return;}host.hidden=false;
      host.replaceChildren();host.className='labor-comparison';host.setAttribute('aria-label','Labor Reconciliation Comparison');
      const heading=el('div',null,'labor-comparison-heading'),title=el('h3',preview?'Draft Labor Redistribution':data.kind==='allocation'?'Labor Allocation Comparison':'Labor Reconciliation Comparison');heading.append(title);
      const controls=el('div',null,'labor-comparison-controls'),mode=el('select');mode.setAttribute('aria-label','Comparison mode');mode.add(new Option('Previous estimate vs updated','previous'));mode.add(new Option('Original manual vs current','original'));mode.value=state.mode;mode.disabled=preview;mode.onchange=()=>{state.mode=mode.value;drawComparison(host,model,state,preview,changedKeys);};controls.append(mode);
      const unitToggle=el('div',null,'labor-comparison-toggle');unitToggle.setAttribute('role','group');unitToggle.setAttribute('aria-label','Comparison units');for(const [value,label] of [['hours','Person-hours'],['seconds','Seconds / '+model.unit]]){const b=button(label,()=>{state.unit=value;drawComparison(host,model,state,preview,changedKeys);});b.setAttribute('aria-pressed',String(state.unit===value));unitToggle.append(b);}controls.append(unitToggle);heading.append(controls);host.append(heading);
      const rows=model.rows.filter(row=>row.applicable),q=model.quantity;
      const previous=data[preview?'previous':state.mode],current=data.current,beforeLabel=preview?'Previously recorded':state.mode==='original'?'Original manual':'Previous estimate',afterLabel=preview?'Revised allocation':state.mode==='original'?'Current estimate':data.kind==='allocation'?'Revised allocation':'Updated estimate';
      const display=value=>value==null?'—':state.unit==='hours'?hours(value):num(value/q)+' s';
      const signed=value=>value==null?'—':(Math.abs(value)<1e-6?'':value<0?'−':'+')+display(Math.abs(value));
      const difference=(a,b)=>a==null||b==null?null:b-a,percentage=(a,d)=>a!=null&&a>0&&d!=null?(Math.abs(d)<1e-6?'':d<0?'−':'+')+num(Math.abs(d/a*100))+'%':'—';
      const tone=d=>d==null||Math.abs(d)<1e-6?'unchanged':d<0?'decrease':'increase';
      const total=values=>rows.every(row=>values[row.key]!=null)?rows.reduce((sum,row)=>sum+values[row.key],0):null;
      const beforeTotal=total(previous),afterTotal=total(current),delta=difference(beforeTotal,afterTotal);
      const summary=el('div',null,'labor-comparison-summary');
      for(const [label,value,status] of [[beforeLabel+' total',display(beforeTotal),'previous'],[afterLabel+' total',display(afterTotal),'updated'],['Labor difference',signed(delta),tone(delta)],['Percentage change',percentage(beforeTotal,delta),tone(delta)]]){const cell=el('div',null,'labor-comparison-total');cell.dataset.tone=status;cell.append(el('small',label),el('strong',value));summary.append(cell);}host.append(summary);
      const evidence=el('div',null,'labor-comparison-evidence');const latest=data?.latestBatch,sample=model.sample;
      const batch=latest&&(model.batches||[]).find(row=>row.id===latest.batchId);
      evidence.append(el('span',latest?'Latest verified batch'+(batch?' #'+batch.number:'')+' · '+hours(latest.seconds)+' / '+num(latest.quantity)+' '+latest.unit:'Latest verified batch · —'),el('span',sample?'Weighted overall · '+num(sample.secondsPerUnit)+' s / '+model.unit+' · '+sample.batchCount+' verified '+(sample.batchCount===1?'batch':'batches'):'Weighted overall · No verified contributing batches'),el('span','Standard batch · '+num(q)+' '+model.unit));if(preview||data.kind==='allocation')evidence.append(el('strong',delta!=null&&Math.abs(delta)<=1?'Redistribution · total unchanged':'Planning allocation adjustment'));host.append(evidence);
      const max=Math.max(0,...rows.flatMap(row=>[previous[row.key]||0,current[row.key]||0]));
      const legend=el('div',null,'labor-comparison-legend');for(const [kind,label] of [['previous',beforeLabel],['updated',afterLabel]]){const item=el('span',label);item.dataset.series=kind;legend.append(item);}legend.append(el('span','Common scale 0–'+display(max)));host.append(legend);
      const groups=el('div',null,'labor-comparison-groups');
      for(const row of rows){const a=previous[row.key],b=current[row.key],d=difference(a,b),group=el('div',null,'labor-comparison-group');group.dataset.processKey=row.key;
        const name=el('div',null,'labor-comparison-process');name.append(el('strong',row.name));const change=el('span',signed(d)+' · '+percentage(a,d),'labor-comparison-change');change.dataset.tone=tone(d);name.append(change);if(preview&&changedKeys.has(row.key)||row.effective?.label==='Manual Revision')name.append(el('small','Administrator-adjusted estimate'));else if(row.effective?.source==='local_reconciled')name.append(el('small','Proportionally reconciled'));else if(row.effective?.source==='local_completed_batch')name.append(el('small','Measured process labor'));if(row.allocationProportion!=null)name.append(el('small',num(row.allocationProportion*100)+'% allocation basis'));group.append(name);
        const bars=el('div',null,'labor-comparison-bars');for(const [kind,value,label] of [['previous',a,beforeLabel],['updated',b,afterLabel]]){const line=el('div',null,'labor-comparison-bar-line'),track=el('div',null,'labor-comparison-track'),bar=el('div',null,'labor-comparison-bar');bar.dataset.series=kind;bar.style.width=(value!=null&&max>0?100*value/max:0)+'%';track.append(bar);const amount=el('span',display(value),'labor-comparison-value');line.setAttribute('aria-label',row.name+' '+label+' '+display(value));line.append(track,amount);bars.append(line);}group.append(bars);groups.append(group);
      }host.append(groups);
    }
  function mount(host,{itemId,units,onSaved=async()=>{}}){
    let model,reference,unit,saveButton,resetButton,feedback,queue,queueBody,metrics,allocationSummary,comparisonHost,fields=new Map(),drafts=new Map(),pending,token,allocationToken,activeReview,loading=false;
    const comparisonState={mode:'previous',unit:'hours'};
    const dirty=()=>Boolean(model&&(drafts.size||Number(reference?.value||0)!==Number(model.quantity||0)||(unit?.value||'')!==(model.unit||'')));
    const endpoint='/products/'+itemId;
    function currentQuantity(){return Number(reference.value);}
    function sameUnit(){return unit.value===(model.unit||'');}
    function draftValue(row){const edit=drafts.get(row.key);if(!edit||edit.clear)return edit||null;return {...edit,variableHours:edit.variableHours*currentQuantity()/edit.referenceQuantity};}
    function revisedRate(row){const edit=draftValue(row),active=sameUnit()?row.effective:null;if(edit?.clear)return null;if(edit)return {fixedSeconds:edit.fixedHours*3600,secondsPerUnit:edit.variableHours*3600/currentQuantity()};return active;}
    function refreshDisplay(){
      if(!model)return;
      const q=currentQuantity(),valid=positive(q)&&Boolean(unit.value),compatible=sameUnit();
      let known=0,knownCount=0,baseline=0,baselineCount=0,allocated=0,allocatedCount=0,applicable=0;
      for(const row of model.rows){
        const view=fields.get(row.key),edit=draftValue(row);if(!view)continue;
        view.manual.disabled=view.fixed.disabled=view.variable.disabled=!row.applicable||!valid;
        view.manual.placeholder=valid?'Missing':'Set quantity and unit';
        if(row.applicable)applicable++;
        const original=compatible&&valid?amount(row.manual,q):null,active=compatible&&valid?amount(row.effective,q):null,revised=valid?amount(revisedRate(row),q):null;
        if(row.applicable&&active!=null){known+=active;knownCount++;}
        if(row.applicable&&original!=null){baseline+=original;baselineCount++;}
        if(row.applicable&&revised!=null){allocated+=revised;allocatedCount++;}
        const assign=(input,value)=>{if(document.activeElement!==input)input.value=value;};
        if(!edit){assign(view.manual,active==null?'':String(Number((active/3600).toFixed(6))));assign(view.fixed,active==null?'':String(Number((row.effective.fixedSeconds/3600).toFixed(6))));assign(view.variable,active==null?'':String(Number((row.effective.secondsPerUnit*q/3600).toFixed(6))));}
        else if(edit.clear){assign(view.manual,'');assign(view.fixed,'');assign(view.variable,'');}
        else{assign(view.manual,String(Number((edit.fixedHours+edit.variableHours).toFixed(6))));assign(view.fixed,String(Number(edit.fixedHours.toFixed(6))));assign(view.variable,String(Number(edit.variableHours.toFixed(6))));}
        view.effective.textContent=row.applicable?hours(active):'—';view.seconds.textContent=row.applicable&&revised!=null&&valid?num(revised/q):'—';
        const source=row.effective?.source;
        view.source.replaceChildren(badge(!row.applicable?'Not applicable':active==null?'Missing':source==='local_reconciled'?'Reconciled':source==='local_completed_batch'?'Measured':row.effective.label==='Manual Revision'?'Manual Revision':source==='local_manual'?'Manual Entry':row.effective.label||'Manual Entry',!row.applicable?'na':active==null?'missing':source==='local_reconciled'?'reconciled':source==='local_completed_batch'?'measured':row.effective.label==='Manual Revision'?'revision':'manual'));
        const delta=active!=null&&revised!=null?revised-active:null;
        view.change.replaceChildren(!row.applicable?el('span','—'):revised==null?badge('Missing','missing'):active==null?badge('New estimate','pending'):delta!=null&&Math.abs(delta)>0.01?badge((delta>0?'+':'−')+hours(Math.abs(delta)),delta>0?'increase':'decrease'):badge('Unchanged','na'));
      }
      const complete=applicable>0&&knownCount===applicable,total=complete?known:null;
      const change=complete&&baselineCount===applicable&&model.sample&&compatible?known-baseline:null;
      const definitions=[['Estimated batch labor',knownCount?hours(known):'—',complete?'Complete estimate':knownCount?'Known subtotal · estimates missing':'Estimates missing',complete?'ready':'pending'],['Estimated seconds / '+(unit.value||'unit'),total!=null&&valid?num(total/q):'—',complete?'At standard batch quantity':'Complete estimate required','neutral'],['Recorded production labor',hours(model.recordedSeconds+model.unlinkedSeconds),model.unlinkedSeconds?hours(model.unlinkedSeconds)+' unassigned':'Recorded batch labor','neutral'],['Measured overall average',model.sample&&compatible?num(model.sample.secondsPerUnit)+' sec':'—',model.sample&&compatible?model.sample.batchCount+' verified batches · '+num(model.sample.quantity)+' '+model.unit:'Awaiting verified labor','measured'],['Labor awaiting confirmation',String(model.waitingCount),model.eligibleCount+' ready to confirm',model.waitingCount?'pending':'neutral'],['Labor adjustment',change==null?'—':(change>1?'+':change< -1?'−':'')+hours(Math.abs(change)),change==null?'Awaiting complete estimates':Math.abs(change)>1?num(Math.abs(change)/baseline*100)+'% '+(change>0?'increase':'decrease'):'No adjustment',change>1?'increase':change< -1?'decrease':'neutral']];
      metrics.replaceChildren(...definitions.map(([name,value,sub,status],index)=>{const card=el(index===4?'button':'div',null,'labor-dashboard-metric');if(index===4){card.type='button';card.onclick=()=>{queue.open=true;queue.scrollIntoView({block:'nearest'});};}card.dataset.status=status;card.append(el('span',name,'labor-metric-label'),el('strong',value),el('small',sub));return card;}));
      const benchmark=valid&&compatible&&model.sample?model.sample.secondsPerUnit*q:null,balance=benchmark==null?null:benchmark-allocated,missing=allocatedCount!==applicable;
      const mismatch=balance!=null&&(Math.abs(balance)>.01||missing),balanceLabel=balance==null?'Allocation balance':balance< -.01?'Overallocated hours':balance>.01?'Unallocated hours':'Allocation balance';
      allocationSummary.replaceChildren(...[['Verified labor benchmark',hours(benchmark),benchmark==null?'No verified benchmark':model.sample.batchCount+' verified '+(model.sample.batchCount===1?'batch':'batches'),'measured'],['Total allocated process hours',allocatedCount?hours(allocated):'—',missing?'Known subtotal · missing processes':'Revised planning total','neutral'],[balanceLabel,balance==null?'—':hours(Math.abs(balance)),balance==null?'Awaiting verified labor':mismatch?dirty()?'Separate planning estimate requires confirmation':'Saved planning estimate differs from verified labor':'Matches verified labor',mismatch?'warning':'ready']].map(([label,value,detail,status])=>{const card=el('div',null,'labor-dashboard-metric');card.dataset.status=status;card.append(el('span',label,'labor-metric-label'),el('strong',value),el('small',detail));return card;}));
      saveButton.disabled=!dirty()||!valid||loading||[...fields.values()].some(row=>![row.manual,row.fixed,row.variable].every(input=>input.checkValidity()));
      resetButton.disabled=!dirty()||loading;renderComparison(comparisonHost);
    }
    function recordEdit(row,kind){
      const entry=fields.get(row.key),q=currentQuantity();if(!positive(q))return;
      if(kind==='manual'){
        if(entry.manual.value===''){drafts.set(row.key,{clear:true});entry.fixed.value='';entry.variable.value='';}
        else{const total=entry.manual.valueAsNumber;if(!positive(total)){entry.manual.setCustomValidity('Enter positive hours or leave blank.');saveButton.disabled=true;return;}entry.manual.setCustomValidity('');const edited=draftValue(row),original=sameUnit()?row.effective:null,base=amount(original,q),ratio=edited&&!edited.clear&&edited.fixedHours+edited.variableHours>0?edited.fixedHours/(edited.fixedHours+edited.variableHours):positive(base)?original.fixedSeconds/base:0;drafts.set(row.key,{fixedHours:total*ratio,variableHours:total*(1-ratio),referenceQuantity:q});}
      }else{const fixed=entry.fixed.value===''?0:entry.fixed.valueAsNumber,variable=entry.variable.value===''?0:entry.variable.valueAsNumber;if(!Number.isFinite(fixed)||!Number.isFinite(variable)||fixed<0||variable<0){feedback.textContent='Enter valid nonnegative labor hours.';saveButton.disabled=true;return;}entry.manual.setCustomValidity('');if(fixed+variable===0)drafts.set(row.key,{clear:true});else drafts.set(row.key,{fixedHours:fixed,variableHours:variable,referenceQuantity:q});}
      refreshDisplay();
    }
    async function save(){
      if(loading||!dirty())return;const quantity=currentQuantity();if(!positive(quantity)||!unit.value){feedback.textContent='Enter the standard batch quantity and measurement unit.';return;}
      if([...fields.values()].some(row=>!row.manual.checkValidity())){feedback.textContent='Enter positive manual hours or leave blank.';return;}
      const edits=model.rows.filter(row=>row.applicable).map(row=>{const rate=revisedRate(row);return {processKey:row.key,...(rate?{fixedHours:rate.fixedSeconds/3600,variableHours:rate.secondsPerUnit*quantity/3600}:{clear:true})};});
      const benchmark=sameUnit()&&model.sample?model.sample.secondsPerUnit*quantity:null,total=edits.reduce((sum,row)=>sum+(row.clear?0:(row.fixedHours+row.variableHours)*3600),0),different=benchmark!=null&&(Math.abs(total-benchmark)>.01||edits.some(row=>row.clear));
      if(different&&!confirm('Save a separate planning estimate of '+hours(total)+' against '+hours(benchmark)+' verified labor? '+hours(Math.abs(total-benchmark))+(total>benchmark?' overallocated.':total<benchmark?' unallocated.':' difference; some process estimates are missing.')+' Actual labor records will remain unchanged.'))return;
      const body={quantity,unit:unit.value,token,allocationToken,allocation:true,confirmDifference:different,edits};const key=JSON.stringify(body);if(pending?.key!==key)pending={key,id:crypto.randomUUID()};
      loading=true;saveButton.disabled=true;feedback.textContent='Saving…';try{await api(endpoint+'/estimates',{...body,requestId:pending.id});pending=null;drafts.clear();await load();feedback.textContent='Revised allocation saved.';await onSaved();window.LaborCalculationHistory?.refresh();}catch(error){feedback.textContent=error.message;}finally{loading=false;refreshDisplay();}
    }
    function showReview(batch,container){
      if(activeReview&&activeReview!==container){activeReview.replaceChildren();activeReview.parentElement.hidden=true;}activeReview=container;container.parentElement.hidden=false;container.replaceChildren();
      const heading=el('div',null,'labor-review-heading');heading.append(el('strong','Batch '+batch.number+' · '+batch.date),button('Close review',()=>{container.replaceChildren();container.parentElement.hidden=true;activeReview=null;}));container.append(heading);
      const reload=async()=>{await load(true);await onSaved();window.LaborCalculationHistory?.refresh();};
      window.AdaptiveLabor.fullRecord(container,batch.id,reload,{open:true,unit:batch.unit||model.unit,heading:'Confirm batch labor'});
      if(typeof appendLaborAllocation==='function')appendLaborAllocation(container,batch.id,reload);
    }
    function renderBatchQueue(){
      queue=el('details',null,'labor-dashboard-queue');queue.open=model.waitingCount>0||model.unlinkedSeconds>0;queue.append(el('summary','Review and Confirm Batch Labor'+(model.waitingCount?' · '+model.waitingCount+' awaiting confirmation':'')));queueBody=el('div');queue.append(queueBody);
      if(model.unlinkedSeconds>0)queueBody.append(el('p',hours(model.unlinkedSeconds)+' product-only labor requires batch association. Review the correct batch using Allocate Labor.','labor-review-notice'));
      const table=el('table',null,'labor-queue-table'),head=table.createTHead().insertRow();for(const name of ['Batch / date','Quantity','Recorded labor','Coverage','Status',''])head.append(el('th',name));const body=table.createTBody();
      for(const batch of model.batches){const row=body.insertRow();const values=[`#${batch.number} · ${batch.date}`,num(batch.actualQuantity??batch.quantity)+' '+(batch.unit||model.unit||'')+(batch.actualQuantity!=null?' actual':' planned'),hours(batch.recordedSeconds),batch.attributedSeconds==null?batch.sessionCount+' sessions':hours(batch.attributedSeconds)+' attributed · '+hours(Math.max(0,batch.recordedSeconds-batch.attributedSeconds))+' general'];for(const value of values)row.insertCell().textContent=value;const status=row.insertCell();status.append(badge(batch.confirmed?batch.additionalWork?'Additional work':'Confirmed':batch.eligible?'Ready to confirm':'Review required',batch.confirmed?'ready':batch.eligible?'pending':'missing'));if(batch.warning){const note=el('small',batch.warning);status.append(note);}
        const actions=row.insertCell(),detailRow=body.insertRow(),review=detailRow.insertCell();detailRow.hidden=true;review.colSpan=6;review.className='labor-inline-review';actions.append(button(batch.confirmed?'View':'Review and Confirm',()=>showReview(batch,review)));}
      if(model.batches.length)queueBody.append(table);else queueBody.append(el('p','No standardized batch labor is recorded for this product.'));
    }
    function renderComparison(host){
      const preview=drafts.size>0&&positive(currentQuantity())&&sameUnit();
      let view=model;if(preview){const q=currentQuantity(),rows=model.rows.filter(row=>row.applicable);view={...model,quantity:q,comparison:{...model.comparison,kind:'allocation',previous:Object.fromEntries(rows.map(row=>[row.key,amount(row.effective,q)])),current:Object.fromEntries(rows.map(row=>[row.key,amount(revisedRate(row),q)]))}};}
      drawComparison(host,view,comparisonState,preview,new Set(drafts.keys()));
    }
    function render(preserve=false){
      const oldQty=reference?.value,oldUnit=unit?.value,oldToken=token,oldAllocationToken=allocationToken;fields=new Map();host.replaceChildren();host.className='labor-product-dashboard';
      if(!preserve){drafts.clear();token=model.token;allocationToken=model.allocationToken;}else if(!drafts.size){token=model.token;allocationToken=model.allocationToken;}else{token=oldToken;allocationToken=oldAllocationToken;}
      const title=el('div',null,'labor-dashboard-heading');title.append(el('h2',model.product.name),el('small',model.profile?.status==='published'?'Standardized production':'Provisional planning'));host.append(title);window.LaborCalculationHistory?.link(title,{itemId,product:model.product.name});
      const setup=el('div',null,'labor-dashboard-toolbar');reference=label(setup,'Standard batch quantity',control('number','Standard batch quantity',preserve?oldQty:model.quantity));reference.min='0.000001';unit=el('select');unit.setAttribute('aria-label','Measurement unit');unit.add(new Option('Choose unit',''));for(const value of new Set([...units,...(model.unit?[model.unit]:[])]))unit.add(new Option(value,value));unit.value=preserve?oldUnit||'':model.unit||'';unit.disabled=model.unitLocked;label(setup,'Measurement unit',unit);host.append(setup);
      feedback=el('p',null,'labor-dashboard-feedback');feedback.setAttribute('role','status');host.append(feedback);
      metrics=el('div',null,'labor-dashboard-metrics');host.append(metrics);comparisonHost=el('section');host.append(comparisonHost);
      const allocationHeader=el('div',null,'labor-allocation-heading');allocationHeader.append(el('h3','Process labor allocation'),el('small','Planning person-hours per standard batch'));host.append(allocationHeader);allocationSummary=el('div',null,'labor-dashboard-metrics labor-allocation-metrics');host.append(allocationSummary);const actions=el('div',null,'labor-allocation-actions');saveButton=button('Save Revised Allocation',save);saveButton.className='labor-save-estimates';resetButton=button('Reset Changes',()=>{pending=null;render();});actions.append(saveButton,resetButton);host.append(actions);
      const table=el('table',null,'labor-process-table'),head=table.createTHead().insertRow();for(const name of ['Process','Previously Recorded Hours','Revised Hours',unit.value==='piece'?'Seconds per Piece':'Seconds per Unit','Change'])head.append(el('th',name));const body=table.createTBody();
      for(const process of model.rows){const row=body.insertRow();row.dataset.processKey=process.key;row.insertCell().append(el('strong',process.name));const previous=row.insertCell(),effective=el('strong',null,'labor-effective'),source=el('div');previous.append(effective,source);const editor=row.insertCell(),manual=control('number',process.name+' revised hours');manual.disabled=!process.applicable;manual.placeholder='Missing';editor.append(manual);const expanded=el('details',null,'labor-estimate-advanced');expanded.append(el('summary','Fixed / variable'));const advanced=el('div');const fixed=label(advanced,'Fixed hours',control('number',process.name+' fixed hours')),variable=label(advanced,'Variable hours at standard quantity',control('number',process.name+' variable hours'));expanded.append(advanced);editor.append(expanded);expanded.hidden=!process.applicable;const versions=el('details');versions.append(el('summary','Estimate versions'));expanded.append(versions);versions.addEventListener('toggle',async()=>{if(!versions.open||versions.dataset.loaded)return;try{const history=await api('/estimate-history?'+new URLSearchParams({itemId,processKey:process.key}));for(const v of history.filter(row=>!row.batchOnly)){const entry=el('p',new Date(v.recordedAt).toLocaleString()+' · '+(v.manualRevision?'Manual Revision · ':'')+(v.cleared?'Cleared':hours(v.fixedSeconds)+' fixed + '+hours(v.secondsPerUnit*v.referenceQuantity)+' variable / '+num(v.referenceQuantity)+' '+v.scope[0])+' · '+(v.actor||'Administrator'));if(v.allocation){const evidence=v.allocation;entry.append(el('small','Previous '+hours(evidence.previous?.[process.key])+' · Allocation '+hours(evidence.allocatedSeconds)+' · Verified benchmark '+hours(evidence.benchmarkSeconds)+(evidence.sample?' ('+evidence.sample.batchCount+' batches)':'')+(evidence.confirmedDifference?' · Separate planning total confirmed':''),'labor-allocation-evidence'));}versions.append(entry);}versions.dataset.loaded='true';if(!history.length)versions.append(el('p','No separately saved versions.'));}catch(error){feedback.textContent=error.message;}});
        const seconds=row.insertCell(),change=row.insertCell();seconds.className='labor-number';fields.set(process.key,{manual,fixed,variable,effective,seconds,source,change});window.LaborCalculationHistory?.mark(previous,{itemId,product:model.product.name,processKey:process.key});for(const [index,cell] of [...row.cells].entries())cell.dataset.label=head.cells[index].textContent;
        manual.oninput=()=>{manual.setCustomValidity('');recordEdit(process,'manual');};fixed.oninput=variable.oninput=()=>recordEdit(process,'advanced');}
      host.append(table);if(model.issues.length){const details=el('details',null,'labor-dashboard-issues');details.append(el('summary','Calculation review · '+model.issues.length));for(const issue of model.issues)details.append(el('p',issue));host.append(details);}
      renderBatchQueue();host.append(queue);reference.oninput=()=>refreshDisplay();unit.onchange=()=>{if(drafts.size&&!confirm('Change measurement unit and discard unsaved estimate edits?')){unit.value=model.unit||'';return;}drafts.clear();refreshDisplay();};refreshDisplay();
    }
    async function load(preserve=false){
      if(!host.isConnected)return;try{const data=await api(endpoint);if(!host.isConnected)return;const retain=preserve&&dirty();model=data;render(retain);}catch(error){if(feedback)feedback.textContent=error.message;else host.textContent=error.message;}
    }
    host.textContent='Loading product labor…';load();return {dirty,reload:load};
  }
  return {mount,drawComparison};
})();
