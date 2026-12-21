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
  function mount(parent,version,onApproved){
    const section=el('details',null,'requirements-card'),feedback=el('p'),content=el('div');feedback.setAttribute('role','status');
    section.append(el('summary','Historical Task Mapping'),feedback,content);parent.append(section);
    const root='/admin/historical-task-mapping/'+version.item_id;
    async function load(){
      const data=await api(root+'?versionId='+encodeURIComponent(version.id));content.replaceChildren(el('h4',data.item.name));
      const selection=el('div',null,'requirements-grid'),editor=el('div'),preview=el('div');
      content.append(selection,editor,preview);
      const task=field(selection,'Historical task',{choices:[['','Choose historical task'],...data.tasks.map(row=>[row.id,row.name+' · '+(row.mapping?.status||'Unmapped')])]});
      function edit(){
        editor.replaceChildren();preview.replaceChildren();const row=data.tasks.find(row=>String(row.id)===task.value);if(!row)return;
        const prior=row.mapping,old=prior?.evidence||{};editor.append(el('p',sample(row.sample)),el('p','Measurement basis: '+(old.timingBasis?.unit||'Requires confirmation')));
        const form=el('div',null,'requirements-grid');editor.append(form);
        const status=field(form,'Mapping decision',{choices:[['mapped','Map to standardized process'],['excluded','Exclude historical activity'],['deferred','Defer decision'],...(prior?[['inactive','Deactivate mapping']]:[])],value:prior?.status||'mapped'});
        const process=field(form,'Standardized process',{choices:[['','Choose applicable process'],...data.processes.filter(row=>row.applicable).map(row=>[row.key,row.name])],value:old.processKey||''});
        const historicalBasis=field(form,'Recorded historical measurement unit',{value:old.timingBasis?.unit||''});
        const method=field(form,'Quantity conversion method',{choices:[['unit','One-to-one'],['ratio','Multiply by conversion factor'],['group','Divide by group size'],['weight','Explicit weight conversion']],value:old.conversion?.method||'unit'});
        const factor=field(form,'Quantity conversion factor',{type:'number',value:old.conversion?.factor??1});factor.step='any';
        const rounding=field(form,'Quantity rounding',{choices:[['exact','Exact'],['up','Round up'],['down','Round down'],['nearest','Nearest']],value:old.conversion?.rounding||'exact'});
        const confirmedBasis=field(form,'Confirm historical unit and conversion',{type:'checkbox'}),distinct=field(form,'Confirm this is distinct labor and not another recording of the same work',{type:'checkbox'});
        const from=field(form,'Sample start date',{type:'date',value:old.from||''}),to=field(form,'Sample end date',{type:'date',value:old.to||''});
        const group=field(form,'Alternative workflow group (optional)',{value:old.alternativeGroup||''}),alternative=field(form,'Selected alternative method (optional)',{value:old.alternativeMethod||''});
        const reviewer=field(form,'Reviewing administrator'),reason=field(form,'Mapping review reason');
        function payload(){return {versionId:version.id,taskId:row.id,revision:prior?.revision||0,status:status.value,processKey:process.value,
          timingBasis:{unit:historicalBasis.value,confirmed:confirmedBasis.checked},conversion:{method:method.value,factor:Number(factor.value),rounding:rounding.value,confirmed:confirmedBasis.checked},
          distinctLabor:distinct.checked,from:from.value||null,to:to.value||null,alternativeGroup:group.value,alternativeMethod:alternative.value,reviewer:reviewer.value,reason:reason.value};}
        form.append(button('Preview Historical Mapping',async()=>{
          const body=payload(),value=await api(root+'/preview',body);preview.replaceChildren(el('h4','Mapping preview'),el('p',value.value.taskName+' · '+value.value.status),el('p',sample(value.value.sample)));
          if(value.value.quantity!=null)preview.append(el('p','Standard batch converted to '+number(value.value.quantity)+' '+value.value.timingBasis.unit));
          for(const issue of value.issues)preview.append(el('p',issue));
          const confirm=field(preview,'Confirm individual historical mapping',{type:'checkbox'});
          preview.append(button('Save Historical Mapping',async()=>{if(!confirm.checked||JSON.stringify(body)!==JSON.stringify(payload()))throw Error('Preview and confirm the current mapping before saving.');
            await api(root+'/decision',{...body,token:value.token,confirmed:true,requestId:window.newProductionRequestId()});await load();},feedback));
        },feedback));
      }
      task.onchange=edit;
      const processBox=el('details');processBox.append(el('summary','Preview Combined Process Labor'));content.append(processBox);
      const processForm=el('div',null,'requirements-grid'),output=el('div');processBox.append(processForm,output);
      const chosen=field(processForm,'Applicable process',{choices:data.processes.filter(row=>row.applicable).map(row=>[row.id,row.name]),value:data.processes.find(row=>row.applicable)?.id||''});
      const quantity=field(processForm,'Scheduled quantity for mapping preview',{type:'number',value:data.config.batchQuantity});quantity.step='any';
      processForm.append(button('Calculate Combined Process Estimate',async()=>{
        const body={versionId:version.id,requirementId:chosen.value,quantity:Number(quantity.value)};
        const value=await api(root+'/process-preview',body);output.replaceChildren(el('h4','Combined mapped historical estimate'));
        for(const row of value.components){const card=el('article',null,'requirements-card');card.append(el('p',row.taskName+' · '+sample(row.sample)),el('p',row.conversion.method+' · factor '+row.conversion.factor+' · '+row.conversion.rounding),el('p',number(row.quantity)+' '+row.timingBasis.unit+' · '+number(row.seconds)+' person-seconds'));for(const issue of row.issues)card.append(el('p',issue));output.append(card);}
        output.append(el('p',value.totalSeconds==null?'Incomplete · Known '+number(value.knownSeconds)+' person-seconds':'Total '+number(value.totalSeconds)+' person-seconds'),el('p','Excluded: '+(value.excluded.join(', ')||'None')),el('p','Unmapped or deferred: '+(value.unmapped.join(', ')||'None')),el('p','Mapped to other processes: '+(value.other.join(', ')||'None')));
        for(const issue of value.issues)output.append(el('p',issue));
        if(version.status==='draft'&&value.totalSeconds>0&&body.quantity===data.config.batchQuantity){
          const reviewer=field(output,'Estimate reviewer'),reason=field(output,'Mapped estimate approval reason'),confirm=field(output,'Confirm mapped historical process estimate',{type:'checkbox'});
          output.append(button('Approve Mapped Historical Estimate',async()=>{if(!confirm.checked||chosen.value!==body.requirementId||Number(quantity.value)!==body.quantity)throw Error('Review and confirm the current standard-batch estimate.');
            const updated=await api('/admin/production-requirements/versions/'+version.id+'/approve',{revision:version.revision,requirementId:body.requirementId,source:'mapped',token:value.token,reason:reason.value,reviewer:reviewer.value,requestId:window.newProductionRequestId()});await onApproved(updated);},feedback));
        }
      },feedback));
      const audit=el('details');audit.append(el('summary','Historical Mapping History'));for(const event of data.history) audit.append(el('p',event.evidence.taskName+' · '+event.status+' · Revision '+event.revision+' · '+event.recorded_at+' · '+event.actor+' · '+event.evidence.reason));content.append(audit);
    }
    section.addEventListener('toggle',()=>{if(section.open)load().catch(error=>{feedback.textContent=error.message;});});
  }
  return {mount};
})();
