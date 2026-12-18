window.ProductionRescheduling=(()=>{
  const root='/admin/production-rescheduling';
  const node=(tag,text)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;return el;};
  const hours=value=>value==null?'Unknown':Number(value).toLocaleString(undefined,{maximumFractionDigits:2})+' h';
  async function request(path,body) {
    const response=await adminFetch(root+path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
    const value=await response.json().catch(()=>null);
    if(!response.ok||!value)throw new Error(value?.message||'Could not confirm the reschedule.');
    return value;
  }
  function button(label,run,feedback) {
    const el=node('button',label);el.type='button';
    el.onclick=async event=>{
      event.preventDefault();event.stopPropagation();el.disabled=true;
      try{await run();}catch(error){feedback.textContent=error.message;}finally{el.disabled=false;}
    };
    return el;
  }
  function field(parent,label,type,options,value) {
    const wrap=node('label',label),input=node(options?'select':'input');
    input.setAttribute('aria-label',label);
    if(options)for(const [key,name] of options)input.add(new Option(name,key));
    else input.type=type;
    if(value!=null)input.value=value;
    wrap.append(input);parent.append(wrap);return input;
  }
  function list(values) { const ul=node('ul');for(const value of values)ul.append(node('li',value));return ul; }
  function dialog(title) {
    document.getElementById('productionRescheduleDialog')?.remove();
    const open=node('dialog'), header=node('div'), status=node('p');
    status.setAttribute('role','status');
    open.id='productionRescheduleDialog';open.className='production-capacity';
    open.append(header,status);header.append(node('h3',title),button('Close',()=>open.close(),status));
    open.addEventListener('close',()=>open.remove());
    document.body.append(open);open.showModal();
    return {open,status};
  }
  async function inputFor(event,targetDate) {
    let targetRevision=adminScheduleRevisions.get(targetDate);
    if(!targetRevision) {
      const response=await adminFetch('/schedule?from='+targetDate+'&to='+targetDate,{cache:'no-store'});
      if(!response.ok)throw new Error('Could not check the destination date.');
      targetRevision=(await response.json())[0]?.revision||'missing';
    }
    return {batch_id:event.batch_id,sourceDate:event.sourceDate,targetDate,
      sourceRevision:adminScheduleRevisions.get(event.sourceDate)||'missing',
      targetRevision};
  }
  async function finish(result,status,container) {
    if(result.rows) {
      ++adminCalendarLoadSequence;
      await loadAdminCalendar();
    }
    if(result.status!=='done') {
      status.textContent=result.message;
      container.append(button('Retry Pending Reschedule',async()=>{
        const retry=await request('/retry/'+result.requestId,{});
        await finish(retry,status,container);
      },status));
      return;
    }
    status.textContent=result.mirrorPending?'Cook and allocations saved. Calendar mirror reconciliation is pending.':'Cook and allocation changes saved.';
    showMessage(status.textContent,result.mirrorPending?'error':'success');
    container.closest('dialog')?.close();
  }
  async function drop(event,targetDate) {
    if(event.sourceDate===targetDate)return;
    const data=await inputFor(event,targetDate);
    const preview=await request('/preview',data);
    if(!preview.needsConfirmation && !preview.blocked) {
      const {open,status}=dialog('Move Production Cook');
      try {
        const result=await request('/apply',{...data,token:preview.token,requestId:window.newProductionRequestId()});
        await finish(result,status,open);
      }catch(error){status.textContent=error.message;}
      return;
    }
    showPreview(data,preview);
  }
  function showPreview(data,initial) {
    const {open,status}=dialog('Review Production Cook Reschedule');
    open.append(node('p','Cook date '+data.sourceDate+' → '+data.targetDate));
    const requirements=node('details');
    requirements.append(node('summary','Manufacturing requirement status'),list(initial.requirements.map(row=>
      row.name+' · '+row.phase+' · '+row.status+(row.progress!=null?' · '+row.progress+'% confirmed or reported':''))));
    if(initial.requirements.length)open.append(requirements);
    const settings=node('div');settings.className='capacity-grid';open.append(settings);
    const option=field(settings,'Rescheduling option','select',[
      ['A','A · Move cook and unfinished downstream work'],['B','B · Move cook only'],
      ['C','C · Move cook and return selected downstream work to unscheduled']
    ],'A');
    const reason=field(settings,'Rescheduling reason (optional)','text');
    const pattern=node('fieldset');pattern.append(node('legend','Confirm operating weekdays for proposed offsets'));
    const weekdays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'].map((day,i)=>[i,field(pattern,day,'checkbox')]);
    open.append(pattern,node('p','Choose the operating weekdays or explicitly enter proposed downstream dates. Confirm a weekend cook date as an operating day.'));
    const lines=node('div'), impact=node('div'), controls=node('div');
    open.append(lines,controls,impact);
    let inputs=new Map(), previous;
    function draw(plan) {
      previous=plan;
      lines.replaceChildren();
      inputs=new Map();
      for(const item of plan.draft) {
        const group=node('fieldset');group.append(node('legend',item.name+' · '+item.phase+' · '+item.status),
          node('p',item.row.work_date+' · '+hours(item.row.minutes/60)+' · '+(item.employeeName || (item.row.employee_id?'Employee '+item.row.employee_id:'Open labor'))));
        const choices=[['keep','Keep current work date']];
        if(!item.locked&&(!item.downstream||option.value==='A'))choices.push(['move','Move allocation']);
        if(!item.locked&&item.downstream&&option.value==='C')choices.push(['unschedule','Return to unscheduled work']);
        const action=field(group,'Action · '+item.name,'select',choices,item.action);
        const date=field(group,'Proposed date · '+item.name,'date',null,item.proposed);
        date.disabled=item.associated||item.locked||action.value!=='move';
        date.dataset.manual='false';
        date.oninput=()=>{date.dataset.manual='true';};
        action.onchange=()=>{date.disabled=item.associated||item.locked||action.value!=='move';};
        const review=item.review?field(group,'I reviewed split, historical or partially completed work · '+item.name,'checkbox'):null;
        if(review)review.checked=item.acknowledged;
        inputs.set(item.row.allocation_id,{action,date,review});
        lines.append(group);
      }
      impact.replaceChildren(list(plan.rows.map(row=>row.day+' · Available '+hours(row.available)+' · Scheduled '+hours(row.before)+
        ' → '+hours(row.after)+' · Generated '+hours(row.generatedBefore)+' → '+hours(row.generatedAfter)+' · Shortage '+hours(row.shortage)+(row.complete?'':' · Provisional')+
        (row.employeeConflicts.length?' · Review '+row.employeeConflicts.join(', '):''))),list(plan.warnings));
    }
    function choices() {
      return Object.fromEntries([...inputs].map(([id,row])=>[id,{action:row.action.value,
        date:row.action.value==='move' && row.date.dataset.manual==='true'?row.date.value:null,
        reviewed:row.review?.checked===true}]));
    }
    const days=()=>weekdays.filter(([,field])=>field.checked).map(([id])=>id);
    let approvedBody,approvedSelections,requestId;
    const signature=()=>JSON.stringify([option.value,days(),choices()]);
    async function refresh(useChoices) {
      const changes=useChoices?choices():{};
      const body={...data,option:option.value,operatingDays:days(),changes};
      const plan=await request('/preview',body);
      draw(plan);
      for(const [id,selection] of Object.entries(changes)) {
        const entry=inputs.get(id);
        if(entry&&selection.date)entry.date.dataset.manual='true';
      }
      approvedBody=body;
      approvedSelections=signature();
      acknowledge.checked=false;
      requestId=null;
      return plan;
    }
    option.onchange=async()=>{status.textContent='';try{await refresh(false);}catch(error){status.textContent=error.message;}};
    draw(initial);
    controls.append(button('Refresh Rescheduling Preview',async()=>{status.textContent='';await refresh(true);},status));
    const acknowledge=field(controls,'I reviewed the proposed dates, capacity and scheduling warnings','checkbox');
    approvedBody=data;
    approvedSelections=signature();
    controls.append(button('Confirm Cook Reschedule',async()=>{
      if(signature()!==approvedSelections)throw new Error('Refresh the preview to review your changes before confirming.');
      const plan=previous;
      if(!acknowledge.checked||plan.blocked)throw new Error('Resolve the review items and acknowledge the proposed reschedule.');
      const payload={...approvedBody,token:plan.token,confirmed:true,reason:reason.value,requestId:requestId||window.newProductionRequestId()};
      requestId=payload.requestId;
      let result;
      try{result=await request('/apply',payload);}
      catch(error) {
        impact.append(button('Retry Same Submission',async()=>finish(await request('/apply',payload),status,impact),status));
        throw error;
      }
      await finish(result,status,impact);
    },status));
  }
  function mobile(event) {
    const {open,status}=dialog('Move Production Cook');
    const date=field(open,'New cook date','date');
    open.append(button('Review Cook Move',async()=>{
      if(!date.value)throw new Error('Choose a destination date.');
      await drop(event,date.value);
    },status));
  }
  function history(parent,batch) {
    const box=node('details'),body=node('div'),feedback=node('p');box.append(node('summary','Cook Rescheduling History'),body,feedback);parent.append(box);
    async function load() {
      const rows=await request('/history/'+batch.id);
      body.replaceChildren();
      if(!rows.length)body.append(node('p','No recorded reschedules.'));
      for(const row of rows) {
        const record=node('article');
        record.append(node('p',row.source+' → '+row.target+' · Option '+row.option+' · '+row.status+' · '+row.recordedAt+
          ' · '+(row.reason||'No reason recorded')),list(row.actions.map(change=>change.name+' · '+change.row.work_date+' → '+
          (change.proposed||'Unscheduled'))),list(row.warnings));
        if(row.outcome?.mirrorPending)record.append(node('p','Calendar mirror reconciliation needs review.'));
        if(row.outcome?.reconciled)record.append(node('p','Existing allocations retained after review · '+row.outcome.reconciliationReason));
        if(row.status==='pending') {
          const reason=field(record,'Reconciliation reason','text');
          record.append(button('Retry Pending Reschedule',async()=>finish(await request('/retry/'+row.id,{}),feedback,record),feedback),
            button('Keep Current Allocations and Resolve Pending Move',async()=>{
              if(!window.confirm('Keep all current allocation records and resolve this pending move?'))return;
              await finish(await request('/reconcile/'+row.id,{reason:reason.value,confirmed:true}),feedback,record);
            },feedback));
        }
        body.append(record);
      }
    }
    box.addEventListener('toggle',()=>{if(box.open)load().catch(error=>{feedback.textContent=error.message;});});
  }
  return {drop,mobile,history};
})();
