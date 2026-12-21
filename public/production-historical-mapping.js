window.ProductionHistoricalMapping=(()=>{
  const el=(tag,value,cls)=>{const node=document.createElement(tag);if(value!=null)node.textContent=value;if(cls)node.className=cls;return node;};
  const number=value=>value==null?'Unavailable':new Intl.NumberFormat(undefined,{maximumFractionDigits:4}).format(value);
  async function api(path,body){const response=await adminFetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});const value=await response.json().catch(()=>null);if(!response.ok||!value)throw Error(value?.message||'Historical mapping unavailable.');return value;}
  function field(parent,label,{choices,type='text',value=''}={}){
    const wrap=el('label',label),input=el(choices?'select':'input');input.setAttribute('aria-label',label);
    if(choices)for(const [key,name] of choices)input.add(new Option(name,key));else input.type=type;
    if(type==='checkbox')input.checked=Boolean(value);else input.value=value??'';wrap.append(input);parent.append(wrap);return input;
  }
  function button(label,handler,feedback){const result=el('button',label);result.type='button';result.onclick=async()=>{result.disabled=true;try{await handler();feedback.textContent='';}catch(error){feedback.textContent=error.message;}finally{result.disabled=false;}};return result;}
  function sample(row){return `${number(row.secondsPerUnit)} seconds per recorded unit · ${number(row.quantity)} recorded quantity · ${number(row.valid)} observations · ${row.first||'Unknown date'} to ${row.last||'Unknown date'}`;}
  // Each click is an explicit confirmation of the recorded measurement basis.
  // Keep the complete existing mapping scope and use the normal preview/decision
  // transaction, including optimistic revision and request replay protection.
  const matchingRequests=new Map();
  async function confirmMatching(version,component,unit){
    const review=component.review;
    if(!review?.canConfirmMatching||!unit||review.suggestedUnit!==unit)throw Error('Review the recorded historical unit before confirming a conversion.');
    const root='/admin/historical-task-mapping/'+version.item_id;
    const key=JSON.stringify([version.id,version.revision,component.taskId,component.mappingRevision,unit]);
    let decision=matchingRequests.get(key);
    if(!decision){
      const body={versionId:version.id,taskId:component.taskId,revision:component.mappingRevision,status:'mapped',processKey:review.processKey,
        timingBasis:{unit,confirmed:true},conversion:{method:'unit',factor:1,rounding:'exact',confirmed:true},
        distinctLabor:review.distinctLabor===true,from:review.from,to:review.to,alternativeGroup:component.alternativeGroup||'',alternativeMethod:component.alternativeMethod||'',
        reason:'Administrator confirmed one historical recorded unit equals one '+unit+'.'};
      const preview=await api(root+'/preview',body);
      decision={...body,token:preview.token,confirmed:true,requestId:window.newProductionRequestId()};
      matchingRequests.set(key,decision);
    }
    const result=await api(root+'/decision',decision);
    matchingRequests.delete(key);return result;
  }
  function mount(parent,version,onApproved,{needSaved=()=>{},onDirty=()=>{},onSaved=()=>{}}={}){
    const section=el('details',null,'requirements-card'),feedback=el('p'),content=el('div');
    feedback.setAttribute('role','status');
    section.append(el('summary','Historical Task Mapping'),feedback,content);parent.append(section);
    const root='/admin/historical-task-mapping/'+version.item_id;
    let loaded=false, generation=0, timer,loading=null;
    async function load(){
      const data=await api(root+'?versionId='+encodeURIComponent(version.id));
      content.replaceChildren();
      content.append(el('p','Map tasks to their production process. Timing evidence and measurement units are reviewed separately.'));
      const rows=[], table=el('div',null,'historical-mapping-table'), output=el('section',null,'requirements-card');
      const assigned=data.tasks.filter(task=>task.mapping?.status==='mapped').length;
      const excluded=data.tasks.filter(task=>task.mapping?.status==='excluded').length;
      content.append(el('p','Mapping review · '+assigned+' mapped · '+excluded+' excluded · '+(data.tasks.length-assigned-excluded)+' awaiting mapping decision'),table);
      const header=el('div',null,'historical-mapping-row mapping-header');
      for(const title of ['Historical task','Average sec/unit','Observations','Standardized process','Status'])header.append(el('strong',title));
      table.append(header);
      for(const task of data.tasks){
        const prior=task.mapping,old=task.timingEvidence||prior?.evidence||{};
        const group=el('article',null,'historical-mapping-group'),row=el('div',null,'historical-mapping-row');
        table.append(group);group.append(row);group.dataset.historicalTaskId=String(task.id);
        row.append(el('strong',task.name),el('span',number(task.sample.secondsPerUnit)),el('span',number(task.sample.valid)));
        const select=field(row,'Map '+task.name,{choices:[['','Review task'],...data.processes.map(p=>[p.key,p.name]),['excluded','Exclude'],['deferred','Review Later'],...(prior?[['inactive','Deactivate mapping']]:[])],value:prior?.status==='mapped'?old.processKey:prior?.status||''});
        const status=el('span',prior?.status==='mapped'?(task.sample.secondsPerUnit<=0||task.sample.secondsPerUnit==null?'Mapped · no timing':old.timingBasis?.confirmed&&old.conversion?.confirmed?'Mapped · unit confirmed':'Mapped · confirm unit'):prior?.status||'Unmapped');row.append(status);
        const unitBox=el('div',null,'requirements-grid'),advanced=el('details');advanced.append(el('summary','Advanced mapping settings'));group.append(unitBox,advanced);
        const historicalBasis=field(unitBox,'Recorded historical measurement unit',{value:old.timingBasis?.unit||(data.config.batchBasis.confirmed?data.config.batchBasis.unit:'')||''});
        const confirmation=field(unitBox,'Confirm recorded unit and conversion',{type:'checkbox',value:old.timingBasis?.confirmed&&old.conversion?.confirmed});
        const suggested=el('p');unitBox.append(suggested);
        const special=el('div',null,'requirements-grid');unitBox.append(special);
        const method=field(special,'Quantity conversion method',{choices:[['unit','One-to-one'],['ratio','Multiply by factor'],['group','Divide by group size'],['weight','Weight conversion']],value:old.conversion?.method||'unit'});
        const factor=field(special,'Conversion factor',{type:'number',value:old.conversion?.factor??1});factor.step='any';
        const rounding=field(special,'Rounding',{choices:[['exact','Exact'],['up','Round up'],['down','Round down'],['nearest','Nearest']],value:old.conversion?.rounding||'exact'});
        const extras=el('div',null,'requirements-grid');advanced.append(extras);
        const distinct=field(extras,'Include distinct labor (uncheck for overlapping or duplicate work)',{type:'checkbox',value:old.distinctLabor??true});
        const from=field(extras,'Sample start date',{type:'date',value:old.from||''}),to=field(extras,'Sample end date',{type:'date',value:old.to||''});
        const alternativeGroup=field(extras,'Alternative workflow group',{value:old.alternativeGroup||''}),alternativeMethod=field(extras,'Selected alternative method',{value:old.alternativeMethod||''});
        const reason=field(extras,'Optional review note',{value:''});
        const isMapped=()=>data.processes.some(p=>p.key===select.value);
        const sameUnit=()=>historicalBasis.value.trim().toLowerCase()===data.config.batchBasis.unit&&data.config.batchBasis.confirmed;
        const exactUnit=()=>sameUnit()&&method.value==='unit'&&rounding.value==='exact';
        const usable=task.sample.secondsPerUnit>0;
        function visibility(){
          unitBox.hidden=!isMapped()||!usable;special.hidden=exactUnit();
          confirmation.parentElement.hidden=exactUnit()&&confirmation.checked;
          suggested.textContent=exactUnit()?(confirmation.checked?'Matching historical unit confirmed.':'Suggested unit: '+historicalBasis.value+'. Confirm if one recorded unit equals one '+historicalBasis.value+'.'):'Review the recorded unit and its conversion to the standard batch.';
          distinct.parentElement.hidden=!usable;
        }
        const state={task,status,revision:prior?.revision||0,dirty:false,body(){
          const mapped=isMapped(),unit=historicalBasis.value.trim().toLowerCase();
          const exact=exactUnit();
          return {versionId:version.id,taskId:task.id,revision:state.revision,status:mapped?'mapped':select.value,processKey:mapped?select.value:null,
            ...(usable?{timingBasis:{unit,confirmed:confirmation.checked},conversion:unit?{method:exact?'unit':method.value,factor:exact?1:Number(factor.value),rounding:exact?'exact':rounding.value,confirmed:confirmation.checked}:null}:{}),
            distinctLabor:distinct.checked,from:from.value||null,to:to.value||null,alternativeGroup:alternativeGroup.value,alternativeMethod:alternativeMethod.value,
            reason:reason.value||'Administrator reviewed historical task mapping: '+select.options[select.selectedIndex].text};
        }};
        const changed=()=>{state.dirty=true;onDirty(true);status.textContent='Unsaved';visibility();schedulePreview();};
        // An explicitly entered exact unit is a declaration by the administrator.
        // A prefilled suggestion remains unconfirmed until the checkbox is used.
        historicalBasis.addEventListener('input',()=>{confirmation.checked=exactUnit();});
        for(const control of [method,factor,rounding])control.addEventListener('input',()=>{confirmation.checked=false;});
        group.addEventListener('input',changed);group.addEventListener('change',changed);rows.push(state);visibility();
      }
      const save=button('Save Historical Mappings',async()=>{
        needSaved();
        let savedAny=false;
        try{for(const row of rows.filter(row=>row.dirty).sort((a,b)=>Number(a.body().status==='mapped')-Number(b.body().status==='mapped'))){
          const body=row.body(),key=JSON.stringify(body);
          if(row.pending?.key!==key){
            const preview=await api(root+'/preview',body);
            row.pending={key,body:{...body,token:preview.token,confirmed:true,requestId:window.newProductionRequestId()}};
          }
          await api(root+'/decision',row.pending.body);
          savedAny=true;row.dirty=false;row.revision++;row.pending=null;row.status.textContent='Saved';onDirty(rows.some(row=>row.dirty));
        }}finally{if(savedAny)await onSaved();}
        await load();
      },feedback);
      content.append(save,output);
      const audit=el('details');audit.append(el('summary','Historical Mapping History'));
      for(const event of data.history)audit.append(el('p',event.evidence.taskName+' · '+event.status+' · '+event.recorded_at+' · '+event.actor+' · '+event.evidence.reason));
      content.append(audit);
      function schedulePreview(){clearTimeout(timer);timer=setTimeout(()=>preview().catch(error=>{feedback.textContent=error.message;}),350);}
      async function preview(){
        const sequence=++generation,proposals=rows.filter(row=>row.dirty).map(row=>row.body());
        const value=await api(root+'/draft-preview',{versionId:version.id,proposals});
        if(sequence!==generation||!output.isConnected)return;
        output.replaceChildren(el('h4','Combined historical labor per standard batch'));
        if(value.provisional)output.append(el('p','Unsaved mapping preview'));
        for(const row of rows.filter(row=>row.dirty))row.status.textContent=value.errors.find(error=>error.taskId===row.task.id)?.message||(row.task.sample.secondsPerUnit>0?'Ready to save':'Ready to save · no usable timing');
        for(const process of value.processes){
          const name=data.processes.find(p=>p.id===process.requirementId)?.name;
          const card=el('div',null,'mapping-estimate');
          card.append(el('strong',name),el('span',process.totalSeconds==null?'Incomplete · known '+number(process.knownSeconds==null?null:process.knownSeconds/3600)+' hours':number(process.totalSeconds/3600)+' person-hours'));
          const details=el('details');details.append(el('summary','Evidence and issues'));
          for(const component of process.components)details.append(el('p',component.taskName+' · '+sample(component.sample)+' · '+number(component.seconds==null?null:component.seconds/3600)+' hours'),...component.issues.map(issue=>el('p',issue)));
          for(const issue of process.issues)details.append(el('p',issue));card.append(details);
          if(version.status==='draft'&&!proposals.length&&process.totalSeconds>0&&!version.requirements.some(req=>req.id===process.requirementId&&req.approval&&req.approval.source!=='mapped'))card.append(button('Approve Mapped Historical Estimate',async()=>{
            needSaved();if(rows.some(row=>row.dirty))throw Error('Save mapping changes first.');
                if(!confirm('Approve '+name+' using the reviewed historical estimate?'))return;
            const current=await api(root+'/process-preview',{versionId:version.id,requirementId:process.requirementId,quantity:data.config.batchQuantity});
            await onApproved(await api('/admin/production-requirements/versions/'+version.id+'/approve',{revision:version.revision,requirementId:process.requirementId,source:'mapped',token:current.token,reason:'Administrator approved combined mapped historical labor.',requestId:window.newProductionRequestId()}));
          },feedback));
          output.append(card);
        }
      }
      await preview();
    }
    function ensureLoaded(){
      if(loaded)return Promise.resolve();
      if(!loading)loading=load().then(()=>{loaded=true;}).finally(()=>{loading=null;});
      return loading;
    }
    section.addEventListener('toggle',()=>{if(section.open)ensureLoaded().catch(error=>{feedback.textContent=error.message;});});
    return {
      async focusTask(taskId){
        section.open=true;await ensureLoaded();
        const task=content.querySelector('[data-historical-task-id="'+taskId+'"]');
        if(!task)throw Error('Historical task not found. Refresh the mapping workspace.');
        task.scrollIntoView({block:'center'});task.querySelector('[aria-label="Recorded historical measurement unit"]')?.focus();
      },
      async refresh(){if(loaded){clearTimeout(timer);await load();}}
    };
  }
  return {mount,confirmMatching};
})();
