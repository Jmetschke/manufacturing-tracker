window.OutstandingProduction=(()=>{
  const root='/admin/outstanding-production';
  const statuses=['not_started','ready','scheduled','in_progress','partial','completed','blocked','not_applicable','cancelled','closed','unresolved'];
  const label=value=>String(value||'').replaceAll('_',' ');
  const hours=value=>value==null?'Unknown':Number(value).toLocaleString(undefined,{maximumFractionDigits:2})+' h';
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:document.body.dataset.appLocation==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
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
    if(!requests.has(key)) requests.set(key,window.newProductionRequestId());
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
    if(!openCalendarBatchById(day,parseSchedulePayload(rows[0]?.tasks||''),batch.id))throw Error("The scheduled batch could not be located.");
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
    wrap.dataset.manageAllocation='';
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
  async function renderBatch(container,id,people,afterSave,due=[]) {
    container.replaceChildren();
    appendCompletionReconciliation(container,id,afterSave,true,'worklist',due);
    if(id.startsWith('legacy:'))return;
    const model=await request(root+'/batches/'+id),batch=model.batch;
    window.LaborCalculationHistory?.link(container,{itemId:batch.itemId,product:batch.name,batchId:batch.id});
    if(!batch.closed&&(!batch.processPlan||batch.processPlan.provisional)){
      const transition=details('Review Standardized Transition'),workspace=node('div');transition.append(workspace);
      transition.addEventListener('toggle',()=>{if(transition.open&&!workspace.children.length)renderStandardizedTransition(workspace,batch.id,null,afterSave);});container.append(transition);
    }
    const secondary=details('Scheduling, forecasting and diagnostics');
    container.append(secondary);
    container=secondary;
    container.append(node('p','Cook date '+batch.cookDate+' · Quantity '+(batch.quantity??'Unknown')+' '+(batch.basis||'unit unspecified')),
      node('p','Batch '+batch.id+' · Saved profile '+(batch.version??'unavailable')+' · Forecast '+batch.forecastStatus+' · Priority '+batch.priority+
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
    globalThis.ProductionProgress?.admin(container,batch.id,{onSaved:afterSave});
    const forecasts=details('Forecast and Review History');
    forecasts.append(list(model.history.map((row,index)=>'Revision '+row.revision+(index===model.history.length-1?' · Original':'')+' · '+
      hours(row.estimate.totalLaborSeconds==null?null:row.estimate.totalLaborSeconds/3600)+' · '+row.purpose)),
    list(model.reconciliation.map(row=>row.name+' · '+row.change+' · '+hours(row.original==null?null:row.original/3600)+' → '+hours(row.latest==null?null:row.latest/3600))),
    list(model.reviews.map(row=>row.recordedAt+' · '+label(row.status)+' · '+row.reason)));
    if(model.currentPreview)forecasts.append(node('p','Current unsaved preview · '+hours(model.currentPreview.totalLaborSeconds==null?null:model.currentPreview.totalLaborSeconds/3600)));
    container.append(forecasts);
    const reload=()=>afterSave?afterSave():renderBatch(container,id,people);
    container.append(reviewForm(model,null,reload,people));
    for(const row of batch.requirements) {
      const entry=details(row.name+' · '+row.phase+' · '+label(row.status));
      if(row.plannedAllocations?.length)entry.append(node('p','Scheduled open labor · '+row.plannedAllocations.map(value=>value.date+' '+hours(value.seconds/3600)).join(' · ')));
      entry.append(node('p','Full forecast '+hours(row.forecast)+' · Allocated '+hours(row.allocated)+' · Unallocated for scheduling '+hours(row.unallocated)),
        node('p','Past allocation '+hours(row.past)+' · Future allocation '+hours(row.future)+(row.overdue?' · Overdue work remains visible':'')+
          (row.excess>0?' · '+hours(row.excess)+' over latest forecast':'')+(row.needsReconciliation?' · Reconciliation required':'')),
        node('p',row.completion ? 'Completion source · '+row.completion.source+' · '+(row.completion.completedAt||'Time unknown')+
          (row.completion.employeeId?' · '+(people.find(person=>person.id===row.completion.employeeId)?.name||'Employee '+row.completion.employeeId):'') :
          row.progress==null?'Progress not reported':'Approximate progress · '+row.progress+'%'),
        reviewForm(model,row,reload,people));
      if(row.rateProvenance)entry.append(node('p','Labor estimate source · '+(row.rateProvenance.label||row.rateProvenance.source.replaceAll('_',' '))));
      window.LaborCalculationHistory?.mark(entry,{itemId:batch.itemId,product:batch.name,batchId:batch.id,processKey:row.processKey});
      const state=model.progress?.requirements.find(line=>line.id===row.id);
      if(state?.completionUnconfirmed)entry.append(node('p','Completion Unconfirmed — Full Labor Recorded'));
      if(batch.processPlan&&row.processKey)window.AdaptiveLabor?.editor(entry,{batchId:batch.id,processKey:row.processKey,name:row.name,quantity:Number(batch.quantity),unit:batch.basis,rate:row.rateProvenance,reload});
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
  function worklistCard(batch,onExpand,expanded=false){
    const item=details('');
    item.className='production-work-card';
    item.dataset.batchId=batch.id;
    const heading=item.querySelector('summary');heading.className='production-work-card-summary';
    const tasks=(batch.worklist||batch.requirements||[]).filter(row=>!['cancelled','closed','not_applicable'].includes(row.status));
    const completed=tasks.filter(row=>row.status==='completed').length;
    const next=tasks.find(row=>row.status!=='completed')||(batch.requirements||[]).find(row=>row.review?.reworkSeconds>0);
    const name=node('strong',batch.name);name.className='production-work-card-name';
    const info=node('span',[batch.brand==='sb'?'Snackbar':batch.brand==='hijnx'?'Hijnx':batch.brand,
      (batch.quantity??'Quantity unknown')+' '+(batch.basis||'units'),batch.priority===1?'High priority':batch.priority===3?'Low priority':null].filter(Boolean).join(' · '));
    const bar=node('progress');bar.max=Math.max(1,tasks.length);bar.value=completed;bar.setAttribute('aria-label','Completed production tasks');
    heading.append(name,info,bar,node('span',completed+' / '+tasks.length+' tasks complete'),node('span',next?'Next: '+next.name:'No outstanding task'));
    window.LaborCalculationHistory?.mark(heading,{itemId:batch.itemId,product:batch.name,batchId:batch.id});
    if(batch.exception){
      const badges=node('div');badges.className='production-exception-badges';
      const keys=batch.exception.issues.length?batch.exception.issues:[batch.exception.group];
      for(const key of keys.filter(key=>key!=='other')){
        const badge=node('span',key==='overdue'?'Overdue · '+batch.exception.daysOverdue+' days':key==='behind'?'Behind schedule':key==='unscheduled'?'Needs scheduling':key==='unknown'?'Missing information':'On track');
        badge.dataset.exception=key;badges.append(badge);
      }
      heading.append(badges);
    }
    const body=node('div');body.className='production-work-card-body';item.append(body);
    let loaded=false;
    async function expand(){
      if(!item.open||loaded)return;
      loaded=true;body.textContent='Loading batch…';
      try{await onExpand(body);}catch(error){body.textContent=error.message;loaded=false;}
    }
    item.addEventListener('toggle',()=>{item.classList.toggle('expanded',item.open);expand();});
    if(expanded)item.open=true;
    return item;
  }
  async function open(context) {
    const tracked=++generation,panel=document.getElementById('outstandingProductionPanel');
    const filters=grid(), advanced=details('Advanced Filters'), metrics=grid(),content=node('div'), message=status();
    filters.classList.add('production-work-filters');metrics.classList.add('production-exception-summary');content.className='production-worklist-grid';
    panel.replaceChildren(node('h3','Outstanding Production'),filters,advanced,metrics,message,content);
    const visualization=details('Outstanding workload visualization');panel.append(visualization);
    visualization.addEventListener('toggle',()=>{if(visualization.open&&visualization.children.length===1)workloadVisualization(visualization,today(),shift(today(),6),{periodControls:true});});
    const fields={};
    for(const [name,title,type,choices] of [
      ['q','Product or permanent batch ID','search'],['exception','Production exception','select',[['','All'],['overdue','Overdue'],['behind','Behind expected progress'],['unscheduled','Needs scheduling'],['on_track','On track'],['unknown','Unable to assess']]],['brand','Brand','select',[['','All brands'],['hijnx','Hijnx'],['sb','Snackbar']]],
      ['from','Cook date from','date'],['to','Cook date through','date'],['work','Scheduled work date','date'],['requirement','Requirement','search'],
      ['phase','Phase','select',[['','All phases'],...['Cooking','Processing','Packaging','Other or Unclassified'].map(value=>[value,value])]],
      ['status','Status','select',[['','All statuses'],...statuses.map(value=>[value,label(value)])]],
      ['allocation','Allocation review','select',[['','All'],['unallocated','Unallocated'],['partial','Partially allocated'],['overdue','Overdue'],['review','Needs reconciliation']]],
      ['progress','Progress filter','select',[['','All'],['overrun','Potential labor overrun'],['exceeded','Forecast exceeded'],
        ['confirmation','Progress confirmation required'],['incomplete','Remaining estimate incomplete'],['overdue','Currently overdue'],
        ['completed','Confirmed completion'],['closed','Administrative closure']]],
      ['forecast','Forecast','select',[['','All'],['complete','Complete'],['incomplete','Incomplete'],['missing','Missing'],['stale','Stale']]],
      ['priority','Priority','select',[['','All'],[1,'High'],[2,'Normal'],[3,'Low']]],
      ['scope','Work scope','select',[['active','Active work'],['future','Unstarted future production'],['historical','Historical · completion unresolved'],['closed','Closed or completed'],['all','All']]]
    ]) fields[name]=input(['q','priority'].includes(name)?filters:advanced,title,type,choices);
    if (context?.batchId) { fields.q.value = context.batchId; fields.scope.value='all'; }
    if (context?.scope === "historical") fields.scope.value = "historical";
    if (context?.allocation === "overdue") fields.allocation.value = "overdue";
    let people,sequence=0;
    async function load(page=1,expandedBatch) {
      const requestId=++sequence;
      message.textContent='Loading outstanding work…';
      try{
        const options=Object.fromEntries(Object.entries(fields).flatMap(([name,el])=>el.value?[[name,el.value]]:[]));
        const [data,roster]=await Promise.all([request(root+'?'+new URLSearchParams({...options,page,workspace:'exceptions'})),people||request('/admin/employees')]);
        if(tracked!==generation||requestId!==sequence)return;
        people=Array.isArray(roster)?roster:roster.employees;
        message.textContent='';
        metrics.replaceChildren();
        for(const [key,title] of Object.entries(data.labels))if(key!=='other'){
          const control=button(title+' · '+data.totals[key],()=>{fields.exception.value=fields.exception.value===key?'':key;return load();},message);
          control.dataset.exception=key;control.setAttribute('aria-pressed',String(fields.exception.value===key));metrics.append(control);
        }
        content.replaceChildren();
        for(const batch of data.rows){
          content.append(worklistCard(batch,async body=>{
            await renderBatch(body,batch.id,people,()=>load(page,batch.id));
            const secondary=body.querySelector('.outstanding-details:last-child');
            if(secondary){
              const work=details('Remaining work and assigned dates');for(const req of batch.exception.work)work.append(node('p',req.name+' · '+(req.unscheduled?'Needs scheduling · ':'')+hours(req.remainingSeconds==null?null:req.remainingSeconds/3600)+' remaining'),list(req.allocations.map(row=>row.date+' · '+row.status+' · '+hours(row.hours))));
              secondary.prepend(work);if(batch.exception.reasons.length)secondary.prepend(list(batch.exception.reasons));
            }
          },expandedBatch===batch.id));
        }
        if(!data.rows.length)content.append(node('p','No production batches match these filters.'));
        if(page>1)content.append(button('Previous Batches',()=>load(page-1),message));
        if(page*data.pageSize<data.total)content.append(button('Next Batches',()=>load(page+1),message));
      }catch(error){if(tracked===generation&&requestId===sequence)message.textContent=error.message;}
    }
    filters.append(button('Apply Work Filters',()=>load(),message),button('Reset Filters',()=>{
      for(const input of Object.values(fields))input.value='';fields.scope.value='active';return load();
    },message));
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
    const form=allocationForm(model,req,Array.isArray(roster)?roster:roster.employees,async()=>{dialog.close();await loadAdminCalendar();},prior,targetDate);
    form.open=true;
    dialog.append(node('h3',req.name+' · '+model.batch.name),close,form);
    dialog.addEventListener('close',()=>dialog.remove());
    document.body.append(dialog);dialog.showModal();
  }
  function calendar(container,from,sequence) {
    if(adminCalendarCardsSequence===sequence)return;
    const key=from+':'+sequence;
    if(calendarLoad?.key!==key)calendarLoad={key,promise:request(root+'/calendar-cards?'+new URLSearchParams({from,to:shift(from,41)}))};
    const pending=calendarLoad;
    pending.promise.then(({cards})=>{
      if(calendarLoad!==pending||sequence!==adminCalendarLoadSequence||adminCalendarCardsSequence===sequence)return;
      const byDate=new Map();
      for(const card of cards){if(!byDate.has(card.date))byDate.set(card.date,[]);byDate.get(card.date).push(card);}
      adminCalendarCardsByDate=byDate;adminCalendarCardsSequence=sequence;
      if(calendarGestureActive()){renderAdminCalendar(dateOnly(adminCalendarStartDate));return;}
      for(const target of container.querySelectorAll('[data-production-card-date]')){
        const date=target.dataset.productionCardDate,groups=byDate.get(date)||[];
        renderCalendarProductionCards(target,groups);
      }
    }).catch(()=>{
      if(calendarLoad===pending&&sequence===adminCalendarLoadSequence)showMessage('Scheduled manufacturing cards unavailable. Refresh the calendar to retry.','error');
    });
  }
  function workloadVisualization(container,from,to,{periodControls=false}={}){
    const heading=node('h4','Outstanding labor and projected allocation'),filters=grid(),notice=status(),summary=node('div'),chart=node('div'),drill=node('div');
    chart.className='production-workload-chart';drill.className='production-workload-drill';
    container.append(heading,filters,notice,summary,chart,drill);
    const start=periodControls?input(filters,'Workload from','date',null,from):null;
    const end=periodControls?input(filters,'Workload through','date',null,to):null;
    const product=input(filters,'Filter workload product','search'),batch=input(filters,'Filter workload batch','search');
    const process=input(filters,'Filter workload process','select',[['','All processes'],...[
      ['cooking','Cooking'],['postCookingProcessing','Post Cooking Processing'],['packaging','Packaging'],['sealed','Sealed'],['counted','Counted'],['finalCountEnteredMetrc','Final Count in METRC']]]);
    const state=input(filters,'Filter workload status','select',[['','All statuses'],...statuses.map(value=>[value,label(value)])]);
    let revision=0;
    async function load(){
      const requestId=++revision;
      notice.textContent='Loading workload…';
      try{
        const data=await request(root+'/workload?'+new URLSearchParams({from:start?.value||from,to:end?.value||to,product:product.value,batch:batch.value,process:process.value,status:state.value}));
        if(requestId!==revision)return;
        notice.textContent='';
        const totals=data.summary;
        summary.replaceChildren(node('p','Known outstanding across backlog · '+hours(totals.knownHours)+' · '+totals.unknownProcesses+' unknown requirements in '+totals.unknownBatches+' batches · '+totals.uncertainProcesses+' uncertain remaining estimates'),
          node('p','Scheduled '+hours(totals.scheduledHours)+' · Overdue '+hours(totals.overdueHours)+' · Unscheduled '+hours(totals.unscheduledHours)),
          node('p','Period filtered confirmed labor '+hours(totals.periodScheduledHours)+' · '+(totals.availabilityIncompleteDays?'Known facility capacity (partial)':'Facility capacity')+' '+hours(totals.available)+' · Confirmed outstanding demand and other commitments '+hours(totals.required)+' · '+totals.shortageDays+' shortage days'),
          node('p','Advisory projected '+hours(totals.projectedHours)+' · Known labor still unprojected '+hours(totals.unprojectedHours)),
          node('p','Scheduled = confirmed today or later; overdue = confirmed dates in the past; unscheduled = remaining labor without allocations. Projections are advisory and never change schedules.'));
        if(data.warnings.length)summary.append(node('p',data.warnings.length+' batches require identity or calendar review.'));
        const lookup=new Map(data.rows.map(row=>[row.batchId+':'+row.requirementId,row]));
        function showRows(entries,title){
          drill.replaceChildren(node('h4',title));
          for(const entry of entries){
            const row=lookup.get(entry.batchId+':'+entry.requirementId)||entry;
            const card=node('article');card.append(button(row.product+' · '+row.name,()=>original({id:row.batchId,cookDate:row.cookDate}),notice),
              node('p','Batch '+row.batchId+' · '+label(row.status)+' · Priority '+row.priority+' · '+hours(entry.hours??row.hours)+(entry.date?' · '+entry.date:'')+(entry.afterDeadline?' · Beyond deadline':'')+(row.projectionReason?' · '+row.projectionReason:'')));
            if(row.completionUnconfirmed)card.append(node('p','Completion Unconfirmed — Full Labor Recorded'));
            window.LaborCalculationHistory?.mark(card,{itemId:row.itemId,product:row.product,batchId:row.batchId,processKey:row.processKey});
            if(row.processKey&&!row.completed)window.AdaptiveLabor?.editor(card,{batchId:row.batchId,processKey:row.processKey,name:row.name,quantity:Number(row.quantity),unit:row.basis,rate:row.rateProvenance,reload:load});
            drill.append(card);
          }
          if(!entries.length)drill.append(node('p','No contributing requirements.'));
        }
        const processSummary=node('div');processSummary.className='capacity-grid';
        for(const process of [...data.processes,{key:null,name:'Legacy or unresolved'}]){
          const selected=data.rows.filter(row=>row.processKey===process.key&&!row.completed);
          const total=selected.reduce((sum,row)=>sum+(row.hours??0),0);
          processSummary.append(button(process.name+' · '+hours(total)+' · '+selected.filter(row=>row.hours===null).length+' unknown',()=>showRows(selected,process.name),notice));
        }
        summary.append(processSummary,button('Inspect all batches and processes',()=>showRows(data.rows,'All matching requirements'),notice));
        const products=details('Remaining labor by product and batch');
        const grouped=new Map();
        for(const row of data.rows.filter(row=>!row.completed)){
          if(!grouped.has(row.product))grouped.set(row.product,new Map());
          const batches=grouped.get(row.product);
          if(!batches.has(row.batchId))batches.set(row.batchId,[]);
          batches.get(row.batchId).push(row);
        }
        const describe=rows=>hours(rows.reduce((sum,row)=>sum+(row.hours??0),0))+' · '+rows.filter(row=>row.hours===null).length+' unknown';
        for(const [name,batches] of grouped){
          const group=details(name+' · '+describe([...batches.values()].flat()));
          for(const [id,rows] of batches)group.append(button(rows[0].cookDate+' · '+id+' · Priority '+rows[0].priority+' · '+describe(rows),()=>showRows(rows,name+' · '+id),notice));
          products.append(group);
        }
        summary.append(products);

        chart.replaceChildren();
        const max=Math.max(1,...data.days.map(day=>Math.max(day.available??0,day.required+day.projected.reduce((sum,row)=>sum+row.hours,0))));
        const table=node('table');table.className='production-workload-table';
        const head=node('tr');for(const value of ['Date','Facility available','Confirmed demand','Filtered outstanding','Advisory projected','Daily shortage / surplus'])head.append(node('th',value));table.append(head);
        const colors=['#366ba4','#9474b1','#497b58','#a66c35','#257e85','#a54e6b'];
        for(const day of data.days){
          const line=node('div');line.className='production-workload-day';
          const dateButton=button(day.date,()=>showRows([...day.filtered,...day.filteredProjected],day.date),notice);
          const bar=node('div');bar.className='production-workload-bar';
          for(const [index,process] of data.processes.entries()){
            const value=day.processHours[process.key]||0;
            if(value<=0)continue;
            const segment=button(process.name+' '+hours(value),()=>showRows(day.filtered.filter(entry=>lookup.get(entry.batchId+':'+entry.requirementId)?.processKey===process.key),day.date+' · '+process.name),notice);
            segment.style.flexBasis=(value/max*100)+'%';segment.style.background=colors[index];segment.title=process.name+' · '+hours(value);bar.append(segment);
          }
          const projected=day.filteredProjected.reduce((sum,row)=>sum+row.hours,0);
          if(projected){const segment=button('Projected '+hours(projected),()=>showRows(day.filteredProjected,day.date+' · Advisory projection'),notice);segment.className='workload-projected';segment.style.flexBasis=(projected/max*100)+'%';bar.append(segment);}
          if(day.facilityHours>0){const facility=node('span','Facility '+hours(day.facilityHours));facility.style.flexBasis=(day.facilityHours/max*100)+'%';facility.style.background='#88652e';facility.title='Facility task labor '+hours(day.facilityHours);bar.append(facility);}
          const numbers=node('small','Available '+hours(day.available)+' · Confirmed '+hours(day.required)+' · Facility '+hours(day.facilityHours)+(day.unknown?' · '+day.unknown+' unknown':''));
          if(day.available!=null){const marker=node('span');marker.className='workload-capacity-marker';marker.style.left=(day.available/max*100)+'%';bar.append(marker);}
          line.append(dateButton,bar,numbers);chart.append(line);
          const tr=node('tr'),dateCell=node('td');dateCell.append(button(day.date,()=>showRows([...day.filtered,...day.filteredProjected],day.date),notice));tr.append(dateCell);
          for(const value of [hours(day.available)+(day.availabilityComplete?'':' + unknown'),hours(day.required),hours(day.filtered.reduce((sum,row)=>sum+(row.hours??0),0))+(day.filtered.some(row=>row.hours===null)?' + unknown':''),hours(projected),day.capacity.shortage>0?'Shortage '+hours(day.capacity.shortage):day.capacity.unused!==null?'Surplus '+hours(day.capacity.unused):'Incomplete'])tr.append(node('td',value));
          table.append(tr);
        }
        const alt=details('Numerical daily workload table');alt.open=true;const scroll=node('div');scroll.className='workload-table-scroll';scroll.append(table);alt.append(scroll);chart.append(alt);
        drill.replaceChildren(node('p','Select a date, process or workload segment to inspect its contributing batches.'));
      }catch(error){if(requestId===revision)notice.textContent=error.message;}
    }
    filters.append(button('Apply workload filters',load,notice));load();
  }
  async function capacitySummary(container,from,to) {
    try{workload(await request(root+'/overview?'+new URLSearchParams({from,to})),container,false);}
    catch{container.textContent='Outstanding workload summary unavailable.';}
  }
  function appendDailyMetadata(body,batch){
    const secondary=details('Batch information, notes and forecast');
    body.append(secondary);
    secondary.addEventListener('toggle',async()=>{
      if(!secondary.open||secondary.dataset.loaded)return;
      const feedback=status();secondary.append(feedback);
      try{
        const rows=await request('/schedule?from='+batch.cookDate+'&to='+batch.cookDate);
        const entry=getBatchesFromScheduleRows(rows).find(row=>administrativeBatchId(row)===batch.id);
        if(!entry)throw Error('Calendar batch no longer available.');
        entry.metadataBaseRevision=entry.revision;
        appendBatchPriority(secondary,entry,()=>loadDailyReport(batch.id));
        appendBatchMetrc(secondary,entry);
        appendBatchNotes(secondary,entry);
        window.ProductionEvidence?.appendProgress(secondary,entry,true);
        globalThis.ProductionCardForecasts?.append(secondary,entry);
        secondary.dataset.loaded='true';
      }catch(error){feedback.textContent=error.message;}
    });
  }
  async function daily(container,expandedBatch){
    dailyMetrcBatches=[];container.className='production-worklist-grid';
    container.textContent='Loading today’s scheduled work…';
    try{
      const data=await request(root+'/today');
      container.replaceChildren();
      for(const batch of data.rows)container.append(worklistCard(batch,body=>{
        body.replaceChildren(node('p','Cook date '+batch.cookDate+' · Scheduled work '+data.date));
        for(const task of batch.scheduledTasks||[]){const planned=task.plannedLaborAllocations?.find(row=>row.date===data.date);if(planned)body.append(node('p',task.name+' · '+hours(planned.seconds/3600)+' planned today'));}
        appendCompletionReconciliation(body,batch.id,id=>loadDailyReport(id),true,'worklist',batch.due);
        appendDailyMetadata(body,batch);
      },expandedBatch===batch.id));
      if(!data.rows.length)container.append(node('p','No unfinished production assignments scheduled for today.'));
      return data;
    }catch(error){container.textContent=error.message;return null;}
  }

  return {open,calendar,moveAllocation,capacitySummary,daily,workloadVisualization};
})();
