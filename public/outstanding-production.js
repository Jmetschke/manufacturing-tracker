window.OutstandingProduction=(()=>{
  const root='/admin/outstanding-production';
  const statuses=['not_started','ready','scheduled','in_progress','partial','completed','blocked','not_applicable','cancelled','closed','unresolved'];
  const label=value=>String(value||'').replaceAll('_',' ');
  const hours=value=>value==null?'Unknown':Number(value).toLocaleString(undefined,{maximumFractionDigits:2})+' h';
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const shift=(day,days)=>new Date(Date.parse(day)+days*86400000).toISOString().slice(0,10);
  const node=(tag,text)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;return el;};
  const status=()=>{const el=node('p');el.setAttribute('role','status');return el;};
  const grid=()=>{const el=node('div');el.className='capacity-grid';return el;};
  const requests=new Map();
  let generation=0,calendarLoad;
  async function request(path,body) {
    const response=await adminFetch(path,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
    const data=await response.json().catch(()=>null);
    if(!response.ok||data==null) throw new Error(data?.message||'Outstanding production request failed.');
    return data;
  }
  async function save(path,body) {
    const key=JSON.stringify([path,body]);
    if(!requests.has(key)) requests.set(key,crypto.randomUUID());
    const result=await request(path,{...body,requestId:requests.get(key)});
    requests.delete(key);calendarLoad=null;
    return result;
  }
  function input(container,name,type,choices,value) {
    const wrap=node('label',name), el=node(choices?'select':'input');
    el.setAttribute('aria-label',name);
    if(choices) for(const [key,label] of choices) el.add(new Option(label,key));
    else el.type=type;
    if(type==='number')el.step='any';
    if(value!=null)el.value=value;
    wrap.append(el);container.append(wrap);return el;
  }
  function button(name,execute,feedback) {
    const el=node('button',name);el.type='button';
    el.onclick=async event=>{
      event.stopPropagation();
      el.disabled=true;
      try{await execute();}catch(error){feedback.textContent=error.message;}finally{el.disabled=false;}
    };
    return el;
  }
  function details(name) {
    const el=node('details');el.className='outstanding-details';el.append(node('summary',name));return el;
  }
  function list(rows) {
    const ul=node('ul');for(const row of rows)ul.append(node('li',row));return ul;
  }
  async function original(batch) {
    adminCalendarStartDate=startOfWeek(new Date((batch.cookDate||batch.date)+'T12:00:00'));
    showAdminTab('calendar');
    const day=batch.cookDate||batch.date;
    const rows=await request('/schedule?from='+day+'&to='+day);
    renderAdminFocusedScheduleDay(day,parseSchedulePayload(rows[0]?.tasks||''),[]);
    const card=document.querySelector('[data-detail-forecast="'+batch.id+'"]');
    if(card)card.open=true;
  }
  function reviewForm(model,req,reload,people) {
    const batch=model.batch, prior=req?.review||batch.review, scope=req?.id||'batch';
    const wrap=details(req?'Review Requirement Status and Dependencies':'Review Batch Status and Priority'), fields=grid(), message=status();
    wrap.append(fields,message);
    const state=input(fields,'Operational status','select',statuses.map(value=>[value,label(value)]),prior?.status||req?.status||batch.status);
    const reason=input(fields,'Review reason','text');
    const evidence=input(fields,'Reviewed evidence reference (optional)','text',null,prior?.evidence);
    const checklist=req?input(fields,'Explicit checklist completion link','select',[
      ['','No checklist link'],['cooking','Cooking'],['postCookingProcessing','Post-cooking processing'],
      ['packaging','Packaging'],['sealed','Sealed'],['counted','Counted'],['finalCountEnteredMetrc','Final count entered in METRC']
    ],prior?.checklistKey||''):null;
    const progress=req?input(fields,'Approximate manual progress','select',[
      ['','Not reported'],[0,'0%'],[25,'25%'],[50,'50%'],[75,'75%']
    ],prior?.progress===100?'':prior?.progress):null;
    const employee=req?input(fields,'Completed by (optional)','select',[['','Unknown'],...people.map(person=>[person.id,person.name])],
      prior?.employeeId):null;
    const timestamp=req?input(fields,'Completion timestamp in UTC (optional)','text',null,prior?.completedAt):null;
    const setup=req?input(fields,'Fixed setup status','select',[['','Unknown'],['yes','Confirmed complete'],['no','Confirmed unfinished']],
      prior?.setupComplete==null?'':prior.setupComplete?'yes':'no'):null;
    const rework=req?input(fields,'Reviewed additional or rework person-hours','number',null,prior?.reworkSeconds==null?'':prior.reworkSeconds/3600):null;
    if(rework){rework.min=0;rework.step='any';}
    const reviewedRemaining=req?input(fields,'Remaining person-hours supported by reviewed evidence','number',null,
      prior?.reviewedRemainingSeconds==null?'':prior.reviewedRemainingSeconds/3600):null;
    if(reviewedRemaining){reviewedRemaining.min=0;reviewedRemaining.step='any';}
    const reviewedQuantity=req?.laborBasis?input(fields,'Reviewed completed '+req.laborBasis,'number',null,prior?.quantityEvidence?.completed):null;
    if(reviewedQuantity){reviewedQuantity.min=0;reviewedQuantity.step='any';}
    const linkedTask=req?.laborBasis&&batch.generatedTaskIds?.length?input(fields,'Reviewed output task link','select',
      [['','No output link'],...batch.generatedTaskIds.map(id=>[id,id])],prior?.outputLink?.taskId):null;
    const outputBasis=linkedTask?input(fields,'Output measurement basis','text',null,prior?.outputLink?.basis):null;
    const factor=linkedTask?input(fields,'Approved labor units per output unit','number',null,prior?.outputLink?.factor):null;
    if(factor)factor.step='any';
    if(req) wrap.append(node('p','Use a checklist link only when the step establishes completion of this exact requirement. Confirm 100% through the completion status. The optional timestamp uses YYYY-MM-DDTHH:mm:ss.sssZ.'));
    const priority=req?null:input(fields,'Operational priority','select',[[1,'1 · High'],[2,'2 · Normal'],[3,'3 · Low']],batch.priority);
    const target=req?null:input(fields,'Target completion date','date',null,batch.target);
    const prerequisites=[];
    if(req) for(const candidate of batch.requirements.filter(candidate=>candidate.id!==req.id)) {
      const configured=prior?.dependencies?.find(row=>row.id===candidate.id);
      const selected=input(fields,'Prerequisite · '+candidate.name,'checkbox');
      selected.checked=Boolean(configured);
      const wait=input(fields,'Waiting hours · '+candidate.name,'number',null,configured?.waitHours??0);
      prerequisites.push({candidate,selected,wait});
    }
    const future=model.future[scope];
    const disposition=future?.count ? input(fields,'Disposition of '+future.count+' future allocations when closing','select',
      [['','Review at closure'],['keep','Keep future allocations and record why'],['cancel','Cancel future allocations and preserve their history']]):null;
    wrap.append(button('Save Work Review',async()=>{
      await save(root+'/batches/'+batch.id+'/review',{requirementId:scope,revision:prior?.revision??0,
        status:state.value,reason:reason.value,evidence:evidence.value,priority:priority?Number(priority.value):null,
        target:target?.value||null,dependencies:prerequisites.filter(row=>row.selected.checked).map(row=>({id:row.candidate.id,waitHours:row.wait.valueAsNumber})),
        checklistKey:checklist?.value||null,progress:progress?.value ? Number(progress.value):null,
        setupComplete:setup?.value?setup.value==='yes':null,
        reworkSeconds:rework?.value?rework.valueAsNumber*3600:null,
        reviewedRemainingSeconds:reviewedRemaining?.value?reviewedRemaining.valueAsNumber*3600:null,
        quantityEvidence:reviewedQuantity?.value?{basis:req.laborBasis,completed:reviewedQuantity.valueAsNumber}:null,
        outputLink:linkedTask?.value?{taskId:linkedTask.value,basis:outputBasis.value,factor:factor.valueAsNumber}:null,
        employeeId:state.value==='completed' && employee?.value ? Number(employee.value):null,
        completedAt:state.value==='completed' ? timestamp?.value.trim()||null : null,
        futureToken:future?.token,disposition:disposition?.value||null});
      await reload();
    },message));
    return wrap;
  }
  function allocationForm(model,req,people,reload,prior,targetDate) {
    const batch=model.batch, wrap=details(prior?'Edit or Reconcile Allocation':'Schedule Requirement'), fields=grid(), feedback=status(), preview=node('div');
    wrap.append(fields,feedback,preview);
    if(prior && prior.snapshot_id!==batch.snapshotId) wrap.append(node('p','This allocation uses an earlier snapshot. Saving explicitly reassigns this allocation to the selected current requirement.'));
    const selected=input(fields,'Current forecast requirement','select',[['','Choose requirement'],...batch.requirements
      .filter(row=>row.forecast!=null || !row.needsReconciliation).map(row=>[row.id,row.name])],
    batch.requirements.some(row=>row.id===req.id && row.forecast!=null)?req.id:'');
    const date=input(fields,'Work date','date',null,targetDate||prior?.work_date);
    const amount=input(fields,'Allocated person-hours','number',null,prior?prior.minutes/60:'');
    const worker=input(fields,'Assigned employee','select',[['','Open labor'],...people.filter(person=>person.active).map(person=>[person.id,person.name])],prior?.employee_id||'');
    const legacy=input(fields,'Reviewed legacy task ID (optional)','text',null,prior?.legacy_task_id);
    const notes=input(fields,'Allocation notes','text',null,prior?.notes);
    const override=input(fields,'Reviewed override reason (if warned)','text');
    const body=()=>({batchId:batch.id,snapshotId:batch.snapshotId,requirementId:selected.value,workDate:date.value,hours:amount.valueAsNumber,
      employeeId:Number(worker.value)||null,legacyTaskId:legacy.value.trim()||null,notes:notes.value,override:override.value,
      allocationId:prior?.allocation_id,revision:prior?.revision});
    wrap.append(button('Preview Scheduling Impact',async()=>{
      const payload=body();
      const value=await request(root+'/allocations/preview',payload);
      const staff=value.after.workers.find(person=>person.id===payload.employeeId);
      const warning=[...value.warning,...value.after.warnings];
      preview.replaceChildren(list([
        'Available '+hours(value.after.available)+' · Before '+hours(value.before.scheduled)+' · Proposed '+hours(value.after.scheduled),
        'Assigned '+hours(value.before.assigned)+' · Open '+hours(value.before.unassigned),
        'Projected shortage '+hours(value.after.capacity.shortage)+' · Unused '+hours(value.after.capacity.unused),
        ...(staff?['Employee available '+hours(staff.net)+' · Assigned after '+hours(staff.assigned)]:[]),
        ...(value.originAfter?['Former date '+value.originAfter.date+' · Scheduled after '+hours(value.originAfter.scheduled)]:[]),
        ...warning
      ]),button('Save Reviewed Allocation',async()=>{
        const latest=body();
        const {override:oldOverride,...old}=payload,{override:newOverride,...next}=latest;
        if(JSON.stringify(old)!==JSON.stringify(next))throw new Error('Inputs changed. Run the scheduling preview again.');
        await save(root+'/allocations',latest);
        await reload();
      },feedback));
      const horizon=await request('/admin/production-capacity/calendar?'+new URLSearchParams({from:shift(payload.workDate,-1),to:shift(payload.workDate,2)}));
      preview.append(node('p','Nearby dates'),list(horizon.days.map(row=>row.date+' · '+hours(row.available)+' available · '+hours(row.scheduled)+' scheduled')));
    },feedback));
    if(prior) wrap.append(button('Cancel Allocation',async()=>{
      if(!notes.value.trim() || !window.confirm('Cancel this allocation and preserve its history?')) return;
      await save(root+'/allocations',{allocationId:prior.allocation_id,revision:prior.revision,cancelled:true,notes:notes.value});
      await reload();
    },feedback),button('Allocation History',async()=>{
      const history=await request('/admin/production-capacity/allocations/'+prior.allocation_id+'/history');
      preview.replaceChildren(list(history.map(row=>'Revision '+row.revision+' · '+row.work_date+' · '+hours(row.minutes/60)+
        (row.cancelled?' · Cancelled':'')+' · '+row.notes)));
    },feedback));
    return wrap;
  }
  async function renderBatch(container,id,people) {
    const model=await request(root+'/batches/'+id), batch=model.batch;
    container.replaceChildren(node('p','Cook date '+batch.cookDate+' · Batch '+batch.id+' · Quantity '+(batch.quantity??'Unknown')+' '+(batch.basis||'basis unresolved')),
      node('p','Saved profile '+(batch.version??'unavailable')+' · Forecast '+batch.forecastStatus+' · Priority '+batch.priority+
        (batch.target?' · Target '+batch.target:'')));
    const feedback=status();
    globalThis.ProductionRescheduling?.history(container,batch);
    container.append(button('Original Production Card',()=>original(batch),feedback),feedback);
    if(batch.itemId) container.append(button('Production Requirements',()=>showAdminTab('productionRequirements',{itemId:batch.itemId}),feedback));
    container.append(list([...batch.warnings,...batch.pending.map(row=>row.name+' · Applicability unresolved'),
      ...(model.evidenceWarning?[model.evidenceWarning]:[]),
      'Finalized batch labor · '+hours(model.actual?.finalized==null?null:model.actual.finalized/3600000)]));
    if(batch.approvedForecast!=null && model.actual?.finalized>batch.approvedForecast*3600000) {
      container.append(node('p','Finalized batch labor exceeds the approved forecast. Review for a potential labor overrun.'));
    }
    if(model.output?.groups.length)container.append(list(model.output.groups.map(row=>'Output · '+(row.phase||row.batch_task_id||'Batch')+
      ' · '+row.accepted+' accepted / '+row.rejected+' rejected · '+row.basis)));
    if(model.progress && globalThis.ProductionProgress) {
      const section=details('Manufacturing Progress');
      section.append(ProductionProgress.render(model.progress));container.append(section);
    }
    globalThis.ProductionProgress?.admin(container,batch.id).open();
    const forecasts=details('Forecast and Review History');
    forecasts.append(list(model.history.map((row,index)=>'Revision '+row.revision+(index===model.history.length-1?' · Original':'')+' · '+
      hours(row.estimate.totalLaborSeconds==null?null:row.estimate.totalLaborSeconds/3600)+' · '+row.purpose)),
    list(model.reconciliation.map(row=>row.name+' · '+row.change+' · '+hours(row.original==null?null:row.original/3600)+' → '+hours(row.latest==null?null:row.latest/3600))),
    list(model.reviews.map(row=>row.recordedAt+' · '+label(row.status)+' · '+row.reason)));
    if(model.currentPreview)forecasts.append(node('p','Current unsaved preview · '+hours(model.currentPreview.totalLaborSeconds==null?null:model.currentPreview.totalLaborSeconds/3600)));
    container.append(forecasts);
    const reload=()=>renderBatch(container,id,people);
    container.append(reviewForm(model,null,reload,people));
    for(const row of batch.requirements) {
      const entry=details(row.name+' · '+row.phase+' · '+label(row.status));
      entry.append(node('p','Full forecast '+hours(row.forecast)+' · Allocated '+hours(row.allocated)+' · Unallocated for scheduling '+hours(row.unallocated)),
        node('p','Past allocation '+hours(row.past)+' · Future allocation '+hours(row.future)+(row.overdue?' · Overdue work remains visible':'')+
          (row.excess>0?' · '+hours(row.excess)+' over latest forecast':'')+(row.needsReconciliation?' · Reconciliation required':'')),
        node('p',row.completion ? 'Completion source · '+row.completion.source+' · '+(row.completion.completedAt||'Time unknown')+
          (row.completion.employeeId?' · '+(people.find(person=>person.id===row.completion.employeeId)?.name||'Employee '+row.completion.employeeId):'') :
          row.progress==null?'Progress not reported':'Approximate progress · '+row.progress+'%'),
        reviewForm(model,row,reload,people));
      if(row.potentialExcess>0)entry.append(node('p',hours(row.potentialExcess)+' potential excess if earlier allocations are confirmed against this requirement.'));
      if(row.futureOnComplete)entry.append(node('p','Future allocations remain. Review and explicitly keep or cancel them.'));
      if(batch.snapshotId && batch.forecastStatus!=='stale')entry.append(allocationForm(model,row,people,reload));
      for(const allocation of row.allocations) {
        const person=people.find(person=>person.id===allocation.employee_id);
        entry.append(node('p',allocation.work_date+' · '+hours(allocation.minutes/60)+' · '+(person?.name||(allocation.employee_id?'Unresolved employee':'Open labor'))),
          allocationForm(model,row,people,reload,allocation));
      }
      container.append(entry);
    }
  }
  async function open(context) {
    const tracked=++generation,panel=document.getElementById('outstandingProductionPanel');
    const filters=grid(), content=node('div'), message=status();
    panel.replaceChildren(node('h3','Outstanding Production'),filters,message,content);
    const fields={};
    for(const [name,title,type,choices] of [
      ['q','Product or permanent batch ID','search'],['brand','Brand','select',[['','All brands'],['hijnx','Hijnx'],['sb','Snackbar']]],
      ['from','Cook date from','date'],['to','Cook date through','date'],['work','Scheduled work date','date'],['requirement','Requirement','search'],
      ['phase','Phase','select',[['','All phases'],...['Cooking','Processing','Packaging','Other or Unclassified'].map(value=>[value,value])]],
      ['status','Status','select',[['','All statuses'],...statuses.map(value=>[value,label(value)])]],
      ['allocation','Allocation review','select',[['','All'],['unallocated','Unallocated'],['partial','Partially allocated'],['overdue','Overdue'],['review','Needs reconciliation']]],
      ['progress','Progress filter','select',[['','All'],['overrun','Potential labor overrun'],['exceeded','Forecast exceeded'],
        ['confirmation','Progress confirmation required'],['incomplete','Remaining estimate incomplete'],['overdue','Currently overdue'],
        ['completed','Confirmed completion'],['closed','Administrative closure']]],
      ['forecast','Forecast','select',[['','All'],['complete','Complete'],['incomplete','Incomplete'],['missing','Missing'],['stale','Stale']]],
      ['priority','Priority','select',[['','All'],[1,'High'],[2,'Normal'],[3,'Low']]],
      ['scope','Work scope','select',[['active','Active work'],['historical','Historical · completion unresolved'],['closed','Closed or completed'],['all','All']]]
    ]) fields[name]=input(filters,title,type,choices);
    if (context?.batchId) fields.q.value = context.batchId;
    if (context?.scope === "historical") fields.scope.value = "historical";
    if (context?.allocation === "overdue") fields.allocation.value = "overdue";
    let people,sequence=0;
    async function load(page=1) {
      const requestId=++sequence;
      message.textContent='Loading outstanding work…';
      try{
        const options=Object.fromEntries(Object.entries(fields).flatMap(([name,el])=>el.value?[[name,el.value]]:[]));
        const [data,roster]=await Promise.all([request(root+'?'+new URLSearchParams({...options,page})),people||request('/admin/employees')]);
        if(tracked!==generation||requestId!==sequence)return;
        people=Array.isArray(roster)?roster:roster.employees;
        message.textContent='';
        content.replaceChildren(node('p',data.total+' batches · Page '+data.page));
        for(const batch of data.rows) {
          const item=details(batch.name+' · '+batch.cookDate+' · '+batch.forecastStatus+' forecast');
          const body=node('div');
          item.append(node('p','Priority '+batch.priority+' · '+batch.requirements.filter(row=>!['completed','closed','not_applicable'].includes(row.status)).length+
            ' open requirements · '+hours(batch.knownForecast)+' full forecast'),body);
          if(batch.progress && globalThis.ProductionProgress)item.insertBefore(node('p',ProductionProgress.summary(batch.progress)+
            ' · Full unfinished '+ProductionProgress.hours(batch.progress.remaining.fullUnfinishedSeconds)+' · Future '+
            ProductionProgress.hours(batch.progress.requirements.reduce((sum,row)=>sum+row.futureSeconds,0))+' · Unallocated '+
            hours(batch.requirements.some(row=>row.unallocated==null)?null:batch.requirements.reduce((sum,row)=>sum+row.unallocated,0))),body);
          if(!batch.permanent) body.append(list(batch.warnings));
          item.addEventListener('toggle',async()=>{
            if(!item.open||body.children.length)return;
            body.append(node('p','Loading batch…'));
            try{await renderBatch(body,batch.id,people);}catch(error){body.textContent=error.message;}
          });
          content.append(item);
        }
        if(page>1)content.append(button('Previous Batches',()=>load(page-1),message));
        if(page*data.pageSize<data.total)content.append(button('Next Batches',()=>load(page+1),message));
      }catch(error){if(tracked===generation&&requestId===sequence)message.textContent=error.message;}
    }
    filters.append(button('Apply Work Filters',()=>load(),message));
    return load();
  }

  function workload(data,container,showDays) {
    const line=node('p','Older outstanding batches · '+data.olderBatches+' · Known unallocated '+hours(data.olderUnallocated)+
      ' · Overdue requirements '+data.overdue+' · Partial progress '+data.partial+' · Forecast gaps '+data.unknown);
    container.replaceChildren(line);
    if(!showDays)return;
    const host=container.parentElement;
    for(const target of host.querySelectorAll('[data-outstanding-work-date]')) {
      const rows=data.days[target.dataset.outstandingWorkDate]||[];
      target.replaceChildren();
      if(rows.length) {
        const box=details('Downstream work · '+rows.length+' allocations');
        rows.forEach(row=>{
          box.append(button(row.product+' · '+row.name+' · '+hours(row.hours),()=>original({id:row.batchId,cookDate:row.cookDate}),target),
            node('div','Cook '+row.cookDate+' · '+row.employee+' · '+label(row.status)+(row.warning?' · Reconcile forecast':'')));
        });
        target.append(box);
      }
    }
  }
  async function moveAllocation(row,targetDate) {
    const model=await request(root+'/batches/'+row.batchId);
    const req=model.batch.requirements.find(req=>req.id===row.requirementId);
    const prior=req?.allocations.find(allocation=>allocation.allocation_id===row.allocationId);
    if(!prior)throw new Error('This allocation changed. Refresh the calendar before retrying.');
    const roster=await request('/admin/employees');
    const dialog=node('dialog'),close=node('button','Close');
    close.type='button';close.onclick=()=>dialog.close();
    const form=allocationForm(model,req,roster,async()=>{dialog.close();await loadAdminCalendar();},prior,targetDate);
    form.open=true;
    dialog.append(node('h3',req.name+' · '+model.batch.name),close,form);
    dialog.addEventListener('close',()=>dialog.remove());
    document.body.append(dialog);dialog.showModal();
  }
  function calendar(container,from,sequence) {
    const key=from+':'+sequence;
    if(calendarLoad?.key!==key)calendarLoad={key,promise:request(root+'/calendar-work?'+new URLSearchParams({from,to:shift(from,41)}))};
    const pending=calendarLoad;
    pending.promise.then(rows=>{
      if(calendarLoad!==pending)return;
      for(const target of container.querySelectorAll('[data-outstanding-work-date]'))target.replaceChildren();
      for(const row of rows) {
        const target=container.querySelector('[data-outstanding-work-date="'+row.date+'"]');
        if(!target)continue;
        const card=node('div',row.requirement+' · '+row.product+' · Batch '+row.number);
        card.className='calendar-active-allocation';
        setupCalendarEventDrag(card,{...row,id:row.allocationId,kind:'allocation'});
        const feedback=status();
        card.append(button('Move Task',()=>moveAllocation(row),feedback),feedback);
        target.append(card);
      }
    }).catch(()=>{
      if(calendarLoad===pending) {
        const target=container.querySelector('[data-outstanding-work-date]');
        if(target)target.textContent='Scheduled manufacturing work unavailable.';
      }
    });
  }
  async function capacitySummary(container,from,to) {
    try{workload(await request(root+'/overview?'+new URLSearchParams({from,to})),container,false);}
    catch{container.textContent='Outstanding workload summary unavailable.';}
  }
  async function daily(container,date=today()) {
    const summary=details('Independently Scheduled Manufacturing Work');
    container.append(summary);
    const fields=grid(), message=status(), results=node('div');summary.append(fields,message,results);
    const selected=input(fields,'Manufacturing work date','date',null,date);
    let sequence=0;
    const load=async()=>{
      const id=++sequence;
      try{
        const rows=await request(root+'/schedule?'+new URLSearchParams({date:selected.value}));
        if(id!==sequence)return;
        results.replaceChildren();
        for(const row of rows) {
          results.append(button(row.product+' · '+row.requirement,()=>{if(row.cookDate)return original({id:row.batchId,cookDate:row.cookDate});},message),
            node('p',row.phase+' · '+hours(row.hours)+' · '+(row.employee||'Open labor')+' · '+label(row.status)+(row.warning?' · '+row.warning:'')));
          const info=row.planning,format=globalThis.ProductionProgress;
          if(info&&format)results.append(node('p','Original cook '+info.originalCookDate+
            (info.pending?' · Schedule pending':' · Current cook '+info.cookDate)+' · Finalized batch labor '+format.hours(info.finalizedSeconds)+
            ' · Expected '+format.pct(info.expectedFraction)+' · Requirement remaining '+format.hours(info.remainingSeconds)+
            (row.overdue?' · Overdue':'')+(info.warning?' · '+info.warning:'')));
        }
        if(!rows.length)results.append(node('p','No independent manufacturing allocations on this date.'));
      }catch(error){if(id===sequence)message.textContent=error.message;}
    };
    selected.onchange=load;
    summary.addEventListener('toggle',()=>{if(summary.open&&!results.children.length)load();});
  }

  return {open,calendar,moveAllocation,capacitySummary,daily};
})();
