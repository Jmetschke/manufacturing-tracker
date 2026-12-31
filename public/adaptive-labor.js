window.AdaptiveLabor=(()=>{
  const root='/admin/adaptive-labor',el=(tag,text)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;return node;},hours=seconds=>seconds==null?'Missing':(seconds/3600).toLocaleString(undefined,{maximumFractionDigits:3})+' h';
  async function api(path,body){const response=await adminFetch(root+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});const result=await response.json().catch(()=>null);if(!response.ok||!result)throw Error(result?.message||'Labor estimate request failed.');return result;}
  function field(parent,label,type,value){const wrap=el('label',label),input=el('input');input.type=type;input.setAttribute('aria-label',label);if(type==='checkbox')input.checked=Boolean(value);else input.value=value??'';if(type==='number'){input.min='0';input.step='any';}wrap.append(input);parent.append(wrap);return input;}
  function button(parent,label,action,message){const b=el('button',label);b.type='button';b.onclick=async()=>{b.disabled=true;try{await action();}catch(error){message.textContent=error.message;}finally{b.disabled=false;}};parent.append(b);return b;}
  function editor(parent,{batchId,versionId,processKey,name,quantity,unit,rate,reload=async()=>{},canSave=()=>true}){
    if(!processKey||(!batchId&&!versionId))return;
    const box=el('details'),summary=el('summary','Planning estimate · '+(rate?.label||'Missing')),message=el('p');message.setAttribute('role','status');box.className='adaptive-estimate-editor';box.append(summary);parent.append(box);
    const baseline=rate?.baseline||rate?.original||null,reference=baseline?.referenceQuantity||quantity;
    if(rate?.sample)box.append(el('p',`${rate.label} · ${rate.sample.batchCount} verified batches · ${rate.sample.quantity} recorded units`));
    if(rate?.issues?.length)box.append(el('p',rate.issues.join(' ')));
    const grid=el('div');grid.className='capacity-grid';box.append(grid);
    const referenceInput=field(grid,'Reference production quantity','number',reference),unitInput=field(grid,'Measurement unit','text',unit||'');unitInput.disabled=Boolean(unit);
    const fixed=field(grid,'Fixed person-hours per batch','number',baseline?.fixedSeconds!=null?baseline.fixedSeconds/3600:0);
    const variable=field(grid,'Quantity-dependent person-hours at reference quantity','number',baseline?.secondsPerUnit!=null?baseline.secondsPerUnit*reference/3600:rate?.source==='local_manual'&&rate.value!=null?rate.value/3600:'');
    const batchOnly=batchId?field(grid,'Only override this batch','checkbox',Boolean(baseline?.batch_id)):null;
    let pending;
    async function save(clear=false){if(!canSave())throw Error('Save the product configuration first.');const body={batchId,versionId,processKey,referenceQuantity:Number(referenceInput.value),unit:unitInput.value.trim(),fixedHours:Number(fixed.value),variableHours:Number(variable.value),batchOnly:Boolean(batchOnly?.checked),clear};const key=JSON.stringify(body);if(pending?.key!==key)pending={key,id:crypto.randomUUID()};await api('/estimate',{...body,requestId:pending.id});pending=null;message.textContent='Planning estimate saved.';await reload();window.LaborCalculationHistory?.refresh();}
    button(box,'Save planning estimate',()=>save(),message);button(box,'Clear planning estimate',()=>{if(confirm('Clear this manual planning estimate? Previous estimates remain in history.'))return save(true);},message);box.append(message);
    const history=el('details');history.append(el('summary','Manual estimate versions'));box.append(history);
    history.addEventListener('toggle',async()=>{if(!history.open||history.dataset.loaded)return;try{const query=new URLSearchParams({processKey,...(batchId?{batchId}:{versionId})}),versions=await api('/estimate-history?'+query);for(const version of versions)history.append(el('p',new Date(version.recordedAt).toLocaleString()+' · '+(version.batchOnly?'Batch override':'Product estimate')+' · '+(version.cleared?'Cleared':hours(version.fixedSeconds)+' fixed + '+hours(version.secondsPerUnit*version.referenceQuantity)+' variable / '+version.referenceQuantity+' '+version.scope[0])));if(!versions.length)history.append(el('p','No separately saved planning estimate versions.'));history.dataset.loaded='true';}catch(error){message.textContent=error.message;}});
  }
  async function simpleEditor({batchId,rows,batchOnly=false,reload=async()=>{}}){
    const popup=el('dialog'),title=el('h3',rows.length===1?rows[0].name:'Bulk Estimate Entry'),message=el('p','Loading batch…'),form=el('form'),actions=el('div');
    popup.className='simple-labor-estimate-dialog';popup.setAttribute('aria-label',title.textContent);message.setAttribute('role','status');actions.className='simple-estimate-actions';popup.append(title,message,form);document.body.append(popup);popup.showModal();
    let saving=false,pending=null;
    const close=()=>{if(!saving){popup.close();popup.remove();}};
    popup.addEventListener('cancel',event=>{event.preventDefault();close();});
    try{
      const model=await api('/batches/'+batchId+'/simple-estimates');if(!popup.open)return;
      const unit=model.unit==='piece'?'Each':model.unit;form.append(el('p',Number(model.quantity).toLocaleString()+' '+unit));
      const inputs=[];
      for(const row of rows){const value=row.estimatedSeconds==null?'':Number((row.estimatedSeconds/3600).toFixed(6)),input=field(form,rows.length===1?'Estimated Person-Hours':row.name+' · Estimated Person-Hours','number',value);input.min='0.000001';input.max='100000';input.required=rows.length===1;inputs.push({row,input});}
      const save=el('button','Save');save.type='submit';save.className='planning-primary';save.title=batchOnly?'Save only for this batch':'Save for future production of this product';const cancel=el('button','Cancel');cancel.type='button';cancel.onclick=close;actions.append(save,cancel);form.append(actions);message.textContent='';
      form.onsubmit=async event=>{event.preventDefault();if(saving)return;const edits=inputs.filter(({input})=>input.value!=='').map(({row,input})=>({processKey:row.key,hours:input.valueAsNumber}));if(!edits.length){message.textContent='Enter estimated person-hours.';return;}const body={token:model.token,batchOnly,edits},key=JSON.stringify(body);if(pending?.key!==key)pending={key,id:crypto.randomUUID()};saving=true;save.disabled=cancel.disabled=true;message.textContent='Saving…';try{await api('/batches/'+batchId+'/simple-estimates',{...body,requestId:pending.id});await reload();saving=false;close();window.LaborCalculationHistory?.refresh();}catch(error){message.textContent=error.message;saving=false;save.disabled=cancel.disabled=false;}};
      inputs[0]?.input.focus();
    }catch(error){message.textContent=error.message;button(popup,'Cancel',close,message);}
  }
  function fullRecord(parent,batchId,reload,options={}){
    const box=el('details'),title=el('summary',options.heading||'Confirm Full Batch Labor Record'),content=el('div'),message=el('p');message.setAttribute('role','status');box.className='adaptive-full-record';box.append(title,message,content);parent.append(box);
    async function load(unit){message.textContent='Loading employee labor evidence…';try{
      const model=await api('/batches/'+batchId+(unit?'?'+new URLSearchParams({unit}):'')),current=model.current;content.replaceChildren();
      if(!model.unit){const choice=field(content,'Confirm production measurement unit','text','');choice.placeholder='piece, package, g, lb…';button(content,'Use measurement unit',()=>load(choice.value.trim()),message);}
      if(current?.valid)content.append(el('p','Full labor recorded · '+hours(current.seconds)+' · '+current.quantity+' '+current.unit+' · '+new Date(current.recordedAt).toLocaleString()));
      else if(current&&!current.revoked)content.append(el('p',current.warning||'Full labor evidence requires review.'));
      content.append(el('p','Verified combined employee and reviewed additional labor: '+hours(model.seconds)));
      if(model.warning)content.append(el('p',model.warning));
      const evidence=el('details');evidence.append(el('summary','Review employee labor records ('+model.sessions.length+')'));
      for(const session of model.sessions)evidence.append(el('p',`${session.employeeName||'Employee '+session.employeeId} · ${new Date(session.startedAt).toLocaleString()} · ${hours(session.seconds)} · ${session.status}`));content.append(evidence);
      const quantity=field(content,'Confirmed actual production quantity ('+(model.unit||'unit unconfirmed')+')','number',model.outputQuantity??current?.quantity??model.scheduledQuantity);
      const confirmScope=field(content,'I confirm this quantity and that all labor for the intended standardized production scope is recorded','checkbox',Boolean(current?.valid));
      const advanced=el('details');advanced.append(el('summary','Optional process attribution / additional work'));
      advanced.append(el('p','Verify a process only when its entire labor is recorded. Additional outstanding work excludes the batch from the overall average until reconciled.'));
      const chosen=[],remaining=[];
      for(const process of model.processes){const row=el('div');row.className='capacity-grid';row.append(el('strong',process.name+' · '+(process.completed?'Completed':'Completion unconfirmed')));const check=field(row,'Verify complete measured labor for '+process.name+' ('+hours(process.seconds||null)+')','checkbox',current?.processSeconds?.[process.key]!=null);check.disabled=!(process.seconds>0);chosen.push([process.key,check]);if(!process.completed){const value=field(row,'Additional remaining person-hours for '+process.name,'number',current?.remaining?.[process.key]||'');remaining.push([process.key,value]);}advanced.append(row);}
      let pending;
      async function submit(revoke=false){const body={token:model.token,unit:model.unit,confirmed:confirmScope.checked,quantity:Number(quantity.value),measuredProcesses:chosen.filter(([,control])=>control.checked&&!control.disabled).map(([key])=>key),remaining:Object.fromEntries(remaining.filter(([,control])=>control.value!=='').map(([key,control])=>[key,Number(control.value)])),revoke};if(!revoke&&!confirmScope.checked)throw Error('Confirm the actual quantity and complete labor scope.');const key=JSON.stringify(body);if(pending?.key!==key)pending={key,id:crypto.randomUUID()};await api('/batches/'+batchId+'/confirm',{...body,requestId:pending.id});message.textContent=revoke?'Full labor confirmation withdrawn.':'Full batch labor recorded. Checklist completion is unchanged.';await reload(batchId);window.LaborCalculationHistory?.refresh();}
      const save=button(content,'Confirm full batch labor',()=>submit(),message);save.disabled=Boolean(model.warning);if(current&&!current.revoked)button(content,'Withdraw full labor confirmation',()=>{if(confirm('Withdraw this labor confirmation while preserving its history?'))return submit(true);},message);
      content.append(advanced);
      if(model.warning)message.textContent='Review the missing or conflicting evidence.';else message.textContent='';box.dataset.loaded='true';
    }catch(error){message.textContent=error.message;}}
    box.addEventListener('toggle',()=>{if(box.open&&!box.dataset.loaded)load(options.unit);});if(options.open)box.open=true;
  }
  return {editor,simpleEditor,fullRecord};
})();
