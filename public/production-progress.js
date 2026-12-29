window.ProductionProgress=(()=>{
  const el=(tag,text)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;return node;};
  const words=value=>String(value??'Unknown').replaceAll('_',' ');
  const hours=value=>value==null?'Unknown':(value/3600).toLocaleString(undefined,{maximumFractionDigits:2})+' h';
  const pct=value=>value==null?'Unknown':(100*value).toLocaleString(undefined,{maximumFractionDigits:1})+'%';
  function list(lines) {const node=el('ul');for(const line of lines)node.append(el('li',line));return node;}
  function detail(title) {const node=el('details');node.append(el('summary',title));return node;}
  function field(parent,title,type,values) {
    const label=el('label',title+' '),input=el(values?'select':'input');
    if(values)for(const [value,name] of values)input.add(new Option(name,value));
    else input.type=type;
    label.append(input);parent.append(label);return input;
  }
  function button(title,action,notice) {
    const node=el('button',title);node.type='button';
    node.onclick=async event=>{
      event.stopPropagation();node.disabled=true;
      try{await action();}catch(error){notice.textContent=error.message;}finally{node.disabled=false;}
    };
    return node;
  }
  async function json(url,body,admin=false) {
    const response=await (admin?adminFetch:fetch)(url,body?{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body)}:{cache:'no-store'});
    const value=await response.json().catch(()=>null);
    if(!response.ok||!value)throw new Error(value?.message||'Could not load manufacturing progress.');
    return value;
  }
  function summary(model) {
    return (model.expected.reviewedAdditionalSeconds!=null?'Known actual (including reviewed labor) ':'Finalized ')+hours(model.expected.actualSeconds)+' · Expected '+pct(model.expected.laborFraction)+
      ' · Confirmed '+pct(model.confirmed.laborFraction)+' · Remaining '+hours(model.remaining.seconds);
  }
  function render(model,{detailed=true}={}) {
    const wrap=el('div');wrap.className='production-progress';
    const bar=el('progress');bar.max=1;bar.setAttribute('aria-label','Labor consumed relative to approved forecast');
    if(model.expected.laborFraction!=null){bar.value=Math.min(1,model.expected.laborFraction);wrap.append(bar);}
    wrap.append(el('p',summary(model)),list([
      'Original forecast '+hours(model.originalForecast?.seconds)+' · Latest applicable forecast '+hours(model.currentForecast?.seconds),
      ...(model.currentForecast?.seconds==null&&model.currentForecast?.knownSeconds!=null?['Known forecast subtotal '+hours(model.currentForecast.knownSeconds)]:[]),
      'Open-session provisional labor '+hours(model.expected.provisionalSeconds),
      'Confirmed '+model.confirmed.count+' of '+model.confirmed.eligibleCount+' requirements',
      'Full forecast of unfinished work '+hours(model.remaining.fullUnfinishedSeconds),
      'Supported remaining subtotal '+hours(model.remaining.supportedSeconds),
      ...(model.remaining.complete?[]:['Planning subtotal with uncertain work '+hours(model.remaining.knownSeconds)]),
      'Projected labor at completion '+hours(model.variance.projection)+' · Projected variance '+hours(model.variance.projectedVariance),
      'Finalized variance from original '+hours(model.variance.finalizedOriginalVariance)+' ('+pct(model.variance.finalizedOriginalFraction)+') · From latest '+hours(model.variance.finalizedRevisedVariance)+' ('+pct(model.variance.finalizedRevisedFraction)+')',
      'Labor above forecast '+hours(model.variance.actualOverApprovedSeconds)+' · Labor beyond confirmed milestones '+hours(model.variance.beyondConfirmedSeconds),
      (model.schedule.pending?'Schedule pending reconciliation':'Current cook '+(model.schedule.cookDate||'unknown'))+
        ' · Original '+(model.schedule.originalCookDate||'unknown')+
        ' · Overdue '+(model.variance.overdueRequirementIds.length+(model.schedule.overdueCook?1:0))+
        ' · Recorded reschedules '+model.schedule.history.filter(row=>row.status==='done').length,
      ...model.warnings
    ]));
    if(!detailed)return wrap;
    if(model.schedule.history.length) {
      const history=detail('Schedule Revisions');
      history.append(list(model.schedule.history.flatMap(row=>[
        row.source+' → '+row.target+' · '+row.status+' · '+row.recordedAt+(row.mirrorPending?' · Mirror reconciliation pending':'')+(row.reconciled?' · Allocations retained after review':''),
        ...row.changes.map(allocation=>(model.requirements.find(req=>req.id===allocation.requirementId)?.name||allocation.requirementId)+
          ' · '+allocation.from+' → '+(allocation.to||'Unscheduled'))
      ])));
      wrap.append(history);
    }
    const byId=new Map(model.expected.milestones.map(row=>[row.id,row]));
    for(const row of model.requirements) {
      const milestone=byId.get(row.id);
      const item=detail(row.phase+' · '+row.name+' · '+words(row.status));
      if(row.completionUnconfirmed)item.append(el('p','Completion Unconfirmed — Full Labor Recorded'+(row.remaining.seconds>0?' · Additional work remains':'')));
      item.append(list([
        'Approved '+hours(row.approvedSeconds)+' · Attributed actual '+hours(row.attributedSeconds)+(row.reviewedLaborSeconds==null?'':' · Reviewed inclusive total '+hours(row.reviewedLaborSeconds))+
          (row.attributedSeconds==null?'':' · Attributed variance '+hours(row.approvedSeconds==null?null:row.attributedSeconds-row.approvedSeconds))+
          (row.phaseSeconds==null?'':' · Phase labor '+hours(row.phaseSeconds)),
        'Expected '+words(milestone?.expectedState)+(milestone?.expectedAtSeconds!=null?' at '+hours(milestone.expectedAtSeconds):'')+
          (milestone?.needsConfirmation?' · Verify progress':''),
        'Reported progress '+(row.progress==null?'Unknown':row.progress+'%')+
          (row.progressAt?' · '+row.progressAt:'')+(row.progressSource?' · '+words(row.progressSource):''),
        ...(row.completion?['Completion evidence '+row.completion.source+' · '+(row.completion.completedAt||'Time unknown')+
          (row.completion.employeeId?' · Employee '+row.completion.employeeId:'')]:[]),
        'Remaining '+hours(row.remaining.seconds)+' · '+words(row.remaining.source)+(row.remaining.uncertain?' · uncertain':''),
        ...(row.remaining.reworkSeconds?['Reviewed rework '+hours(row.remaining.reworkSeconds)]:[]),
        ...(row.quantityEvidence?['Reviewed quantity '+row.quantityEvidence.completed+' '+row.quantityEvidence.basis+
          (row.quantityEvidence.recordedAt?' · '+row.quantityEvidence.recordedAt:'')]:[]),
        ...row.prerequisites.map(dep=>'Prerequisite '+dep.name+(dep.complete?' · confirmed':' · unfinished')+
          (dep.waitHours?' · Waiting '+dep.waitHours+' elapsed hours'+(dep.readyAt?' · after '+dep.readyAt:' · completion time unknown'):'')),
        ...(row.waitingSeconds?['Unattended waiting '+hours(row.waitingSeconds)+' elapsed']:[]),
        'Compatible future allocations '+hours(row.futureSeconds)+' · Potential gap '+hours(row.gapSeconds)+' · Potential excess '+hours(row.excessAllocationSeconds),
        ...row.issues,
        ...row.allocations.map(entry=>entry.work_date+' · '+hours(entry.minutes*60))
      ]));
      wrap.append(item);
    }
    return wrap;
  }
  function card(parent,batch) {
    if(!batch.batch_id)return;
    const box=detail('Manufacturing Progress');parent.append(box);
    box.addEventListener('toggle',async()=>{
      if(!box.open||box.children.length>1)return;
      const message=el('p','Loading manufacturing progress…');box.append(message);
      try {
        const model=(await json('/admin/outstanding-production/batches/'+batch.batch_id,null,true)).progress;
        message.replaceWith(render(model));
      }catch(error){message.textContent=error.message;}
    });
  }
  function employee(parent,employee,target,checklistBatch,admin=false,readOnly=false,onLoaded,onSaved) {
    const box=detail('Production Checklist'),content=el('div');
    const dailyLink=el("a","Open Today’s Production for calendar checklists");
    dailyLink.href="#section=daily";
    box.append(content);
    if(!admin)box.append(dailyLink);
    parent.append(box);
    if(admin)box.addEventListener('click',event=>event.stopPropagation());
    const confirmation=el('dialog');
    confirmation.setAttribute('aria-label','Confirm production tasks');
    parent.append(confirmation);
    let sequence=0;
    async function load() {
      const token=++sequence,id=checklistBatch();
      if(!box.open)return;
      const selected=employee?.value;
      content.textContent=id?'Loading manufacturing requirements…':'Choose a production batch.';
      if(!id)return;
      try {
        const url=(admin?'/admin':'')+'/production-progress/'+id;
        const model=await json(url,null,admin);
        if(sequence!==token)return;
        content.replaceChildren(el('p',model.product+' · '+model.cookDate));
        onLoaded?.(model);
        if(admin) {
          content.append(el('p','Batch '+model.id+' · Quantity '+(model.quantity??'Unavailable')+' '+(model.basis||'')+
            ' · '+words(model.progress?.classification||(model.closed?'Closed':'Active'))));
          if(model.progress)content.append(render(model.progress,{detailed:false}));
          if(!readOnly) {
            employee=field(content,'Confirmation employee',null,[['','Choose employee'],...model.people.map(person=>[person.id,person.name])]);
            employee.value=selected||'';
            employee.onchange=load;
          }
          const names=new Map(model.people.map(person=>[person.id,person.name]));
          const history=detail('Confirmation and Correction History');
          history.append(list([
            ...model.audit.map(record=>new Date(record.recordedAt).toLocaleString()+' · '+(names.get(record.employeeId)||'Employee '+record.employeeId)+
              ' · '+words(record.actor||'employee')+' · '+record.tasks.map(task=>task.name).join(', ')),
            ...model.reviews.map(record=>new Date(record.recordedAt).toLocaleString()+' · '+words(record.status)+' · '+record.reason)
          ]));
          content.append(history);
          const required=model.rows.filter(step=>step.designation==='required'&&step.editable&&
            ['ready','pending'].includes(step.sequenceStatus)&&step.checklistKey!=='finalCountEnteredMetrc');
          if(employee?.value&&required.length) {
            const notice=el('p');notice.setAttribute('role','status');
            content.append(button('Mark All Complete',()=>{
              const last=required.at(-1);
              const feedback=el('p');feedback.setAttribute('role','status');
              confirmation.replaceChildren(el('h3','Confirm remaining manufacturing tasks'),
                el('p','Only the listed manufacturing tasks will be confirmed. Regulatory milestones and batch closure are separate.'),
                list(required.map(step=>step.name)),feedback,
                button('Confirm All Required Tasks',async()=>{
                  await json(url,{employeeId:Number(employee.value),requirementId:last.id,revision:last.revision,
                    calendarRevision:model.calendarRevision,sequenceRevision:model.sequenceRevision,
                    confirmedPreceding:required.slice(0,-1).map(step=>step.id),requestId:window.newProductionRequestId(),progress:100,markAll:true},true);
                  confirmation.close();
                  await load();
                  await onSaved?.();
                },feedback),button('Cancel',()=>confirmation.close(),feedback));
              confirmation.showModal();
            },notice),notice);
          }
        }
        if(model.notApplicable?.length)content.append(el('p','Not Applicable · '+model.notApplicable.join(', ')));
        if(!model.rows.length)content.append(el('p','No manufacturing requirements are available.'));
        for(const step of model.rows) {
          const state=words(step.sequenceStatus);
          const row=detail(step.phase+' · '+step.name+' · '+state[0].toUpperCase()+state.slice(1)),message=el('p');
          if(step.completionUnconfirmed)row.append(el('p','Completion Unconfirmed — Full Labor Recorded'+(step.additionalWork?' · Additional work remains':'')));
          row.append(message);content.append(row);
          if(readOnly||!step.editable||!employee?.value)continue;
          const persist=(progress,reopen=false,confirmedPreceding=[])=>async()=>{
            await json(url,{employeeId:Number(employee.value),requirementId:step.id,
              revision:step.revision,calendarRevision:model.calendarRevision,sequenceRevision:model.sequenceRevision,
              confirmedPreceding,requestId:window.newProductionRequestId(),progress,reopen},admin);
            await load();
            await onSaved?.();
          };
          if(step.status==='completed') {
            if(step.checklistKey&&!admin)row.append(button('Correct Checklist Completion',persist(0,true),message));
            continue;
          }
          const progress=field(row,'Approximate progress','select',[[0,'Not started'],[25,'About 25%'],[50,'About 50%'],[75,'About 75%']]);
          progress.value=step.progress??'0';
          row.append(button('Save Approximate Progress',()=>persist(Number(progress.value))(),message),
            button('Confirm Requirement Complete',async()=>{
              if(!step.preceding.length) return persist(100)();
              const feedback=el('p');
              feedback.setAttribute('role','status');
              confirmation.replaceChildren(el('h3','Confirm '+step.name),el('p',
                'These earlier required tasks are still incomplete. Confirm only if all of these tasks and '+step.name+' are complete:'),
                list(step.preceding.map(task=>task.name)),feedback,
                button('Confirm All as Complete',async()=>{
                  await persist(100,false,step.preceding.map(task=>task.id))();
                  confirmation.close();
                },feedback),
                button('Cancel',()=>confirmation.close(),feedback));
              confirmation.showModal();
            },message));
        }
      }catch(error){if(sequence===token)content.textContent=error.message;}
    }
    box.addEventListener('toggle',load);target?.addEventListener('change',load);
    return { box, refresh: load, open() { box.open = true; box.querySelector('summary').focus(); } };
  }
  function admin(parent,id,{readOnly=false,onLoaded,onSaved}={}) {
    const control=employee(parent,null,null,()=>id,true,readOnly,onLoaded,onSaved);
    control.box.dataset.adminProductionChecklist='';
    return control;
  }
  function planning(parent,from,to) {
    const box=detail('Remaining Work and Future Allocations');parent.append(box);
    box.addEventListener('toggle',async()=>{
      if(!box.open||box.children.length>1)return;
      const message=el('p','Loading remaining work…');box.append(message);
      try {
        const result=await json('/admin/production-performance/planning?'+new URLSearchParams({from,to}),null,true);
        message.textContent=result.length?'Future coverage uses compatible saved allocations across their scheduled dates.':'No remaining work in this planning cohort.';
        for(const batch of result) {
          const batchBox=detail(batch.product+' · Remaining '+hours(batch.remaining.seconds)+(batch.pending?' · Schedule pending':''));
          batchBox.append(el('p','Original '+hours(batch.originalSeconds)+' · Latest '+hours(batch.forecastSeconds)+
            ' · Known planning subtotal '+hours(batch.remaining.knownSeconds)),list(batch.requirements.map(row=>
            row.name+' · Remaining '+hours(row.remaining.seconds)+(row.remaining.uncertain?' · uncertain':'')+' · Future '+
            hours(row.futureSeconds)+' · Covered '+hours(row.coveredSeconds)+' · Gap '+hours(row.gapSeconds)+' · Excess '+hours(row.excessAllocationSeconds))));
          box.append(batchBox);
        }
      }catch(error){message.textContent=error.message;}
    });
  }
  async function performance() {
    const panel=document.getElementById('productionPerformancePanel'),filters=el('div'),output=el('div'),notice=el('p');
    filters.className='capacity-grid';notice.setAttribute('role','status');
    panel.replaceChildren(el('h3','Production Performance'),filters,notice,output);
    const centralDate=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const presets=field(filters,'Date range','select',[['1','Today'],['7','Last 7 days'],['30','Last 30 days'],['90','Last 90 days'],['custom','Custom date range']]);
    const dateFields=el('div');dateFields.className='capacity-grid';
    filters.after(dateFields);
    const fields={from:field(dateFields,'Cook date from','date'),to:field(dateFields,'Cook date through','date'),
      product:field(filters,'Product','search'),status:field(filters,'Production status',null,
        [['','All'],['active','Active'],['completed','Completed'],['administrative_or_unresolved_closure','Administrative or unresolved closure']])};
    const advanced=detail('Advanced Filters');dateFields.after(advanced);
    Object.assign(fields,{brand:field(advanced,'Brand',null,[['','All'],['hijnx','Hijnx'],['sb','Snackbar']]),
      phase:field(advanced,'Phase',null,[['','All'],...['Cooking','Processing','Packaging','Other or Unclassified'].map(v=>[v,v])]),
      requirement:field(advanced,'Requirement','search'),batch:field(advanced,'Batch ID','search'),
      version:field(advanced,'Forecast version','number')});
    const order=field(filters,'Sort batches',null,[['','Newest cook date'],['product','Product'],['actual','Most finalized labor'],['variance','Highest variance']]);
    function dates() {
      dateFields.hidden=presets.value!=='custom';
      if(!dateFields.hidden)return;
      fields.to.value=centralDate;
      fields.from.value=new Date(Date.parse(centralDate)-(Number(presets.value)-1)*86400000).toISOString().slice(0,10);
    }
    presets.value='30';dates();
    presets.onchange=()=>{dates();if(presets.value!=='custom')load();};
    order.onchange=()=>load();
    function displayHours(value){return value==null?'Unavailable':hours(value);}
    function progressBar(parent,label,value) {
      parent.append(el('p',label+' · '+(value==null?'Unavailable':pct(value))));
      if(value==null)return;
      const bar=el('progress');bar.max=1;bar.value=Math.min(1,Math.max(0,value));
      bar.setAttribute('aria-label',label);parent.append(bar);
    }
    let sequence=0;
    async function load(page=1) {
      const token=++sequence;notice.textContent='Loading performance…';
      try {
        const query=new URLSearchParams({page,sort:order.value});
        for(const [key,input] of Object.entries(fields))if(input.value)query.set(key,input.value);
        const model=await json('/admin/production-performance?'+query,null,true);
        if(token!==sequence)return;
        notice.textContent=model.total+' batches · '+model.coverage.eligible+' of '+model.coverage.completed+' confirmed completed batches eligible for aggregated comparisons.';
        output.replaceChildren();
        const rollup=model.summary;
        const headline=el('section');
        headline.append(el('h4','Completed production summary'),
          el('p',rollup.completed+' confirmed complete · '+rollup.eligible+' comparable · '+rollup.excluded+' excluded · '+rollup.awaitingReview+' batches have labor awaiting review'),
          el('p','Estimated '+displayHours(rollup.forecastSeconds)+' · Finalized '+displayHours(rollup.actualSeconds)+
            ' · Variance '+displayHours(rollup.varianceSeconds)+(rollup.fraction==null?'':' ('+pct(rollup.fraction)+')')),
          el('p','Current saved comparable forecast. Variance is finalized labor minus estimate.'));
        output.append(headline);
        const chart=el('section');chart.append(el('h4','Estimated vs actual by product'));
        if(!model.groups.length)chart.append(el('p','No comparable completed production for these filters.'));
        const max=Math.max(1,...model.groups.flatMap(row=>[row.forecastSeconds,row.actualSeconds]));
        for(const group of model.groups) {
          const row=el('article');
          row.append(el('h5',group.product+' · Profile v'+group.version),el('p',group.batchCount+' comparable batches'+
            (group.basis?' · '+group.quantity+' '+group.basis+' per batch':'')+' · Variance '+hours(group.varianceSeconds)+
            (group.fraction==null?'':' ('+pct(group.fraction)+')')));
          for(const [name,value] of [['Estimated',group.forecastSeconds],['Actual finalized',group.actualSeconds]]) {
            const label=el('p',name+' · '+hours(value)),bar=el('meter');bar.max=max;bar.value=value;bar.setAttribute('aria-label',name);
            row.append(label,bar);
          }
          const contributing=detail('Contributing batches');
          for(const batch of group.batches) contributing.append(button((batch.date||'Cook date unavailable')+' · '+batch.id.slice(0,8),
            ()=>showAdminTab('outstandingProduction',{batchId:batch.id}),notice));
          row.append(contributing);
          if(!group.limitedSample&&group.quantity>0&&group.basis&&new Set(group.batches.map(batch=>batch.date)).size>=2) {
            const trend=detail('Historical efficiency · finalized seconds per '+group.basis+' by cook date');
            const normalized=group.batches.filter(batch=>batch.date).sort((a,b)=>a.date.localeCompare(b.date))
              .map(batch=>[batch.date,batch.actualSeconds/group.quantity]);
            const peak=Math.max(1,...normalized.map(([,rate])=>rate));
            for(const [day,rate] of normalized) {
              const meter=el('meter');meter.max=peak;meter.value=rate;meter.setAttribute('aria-label','Actual seconds per '+group.basis+' on '+day);
              trend.append(el('p',day+' · '+rate.toFixed(2)+' s/'+group.basis),meter);
            }
            row.append(trend);
          } else row.append(el('p','Insufficient comparable dates or quantities for an efficiency trend.'));
          chart.append(row);
        }
        output.append(chart);
        const analysis=detail('Advanced Analysis');output.append(analysis);
        const groups=detail('Comparable Product Performance');
        groups.append(list(model.groups.map(row=>row.product+' · Profile v'+row.version+' · '+row.batchCount+' batches · Forecast '+
          hours(row.forecastSeconds)+' · Actual '+hours(row.actualSeconds)+' · Variance '+hours(row.varianceSeconds)+' ('+pct(row.fraction)+')'+
          (row.limitedSample?' · Limited sample':'')+(row.batchCount>=3&&row.varianceSeconds!==0?' · Review historical rates or time studies':'')+
          (row.basis?' · '+row.quantity+' '+row.basis+' per batch':''))));
        groups.append(button('Production Data Readiness',()=>showAdminTab('productionReadiness'),notice),
          button('Production Requirements',()=>showAdminTab('productionRequirements'),notice));analysis.append(groups);
        const attributed=detail('Requirement Performance and Attribution Coverage');
        analysis.append(attributed);
        attributed.addEventListener('toggle',async()=>{
          if(!attributed.open||attributed.children.length>1)return;
          const status=el('p','Loading attributable labor for this page…');attributed.append(status);
          try {
            const evidence=await json('/admin/production-performance/requirements?'+query,null,true);
            status.textContent='Completed comparable batches on this page · '+evidence.eligibleBatches+
              '. Recorded task time can cover only part of a requirement.';
            attributed.append(list(evidence.rows.map(row=>row.product+' · '+row.name+' · Profile v'+row.version+
              ' · Attribution '+row.attributed+' / '+row.total+' · Approved '+hours(row.attributed?row.forecastSeconds:null)+
              ' · Reviewed or attributed actual '+hours(row.attributed?row.actualSeconds:null)+' · Variance '+hours(row.varianceSeconds)+
              (row.attributed<3?' · Limited evidence':' · Review recorded scope and timing coverage before revising rates'))));
          }catch(error){status.textContent=error.message;}
        });
        for(const classification of ['active','completed','administrative_or_unresolved_closure']) {
          const section=el('section');section.append(el('h4',words(classification)));
          const selected=model.rows.filter(row=>row.classification===classification);
          if(!selected.length)section.append(el('p','No batches in this category on the current page.'));
          for(const batch of selected) {
            if(classification!=='administrative_or_unresolved_closure') {
              const card=el('article');card.className='production-performance-card';
              const scope=batch.currentForecast?.scope?JSON.parse(batch.currentForecast.scope):null;
              card.append(el('h5',batch.product+' · '+batch.batchId.slice(0,8)),el('p',
                (batch.schedule.cookDate||'Schedule pending')+(scope?.[1]!=null?' · '+scope[1]+' '+(scope[0]||'units'):'')+
                ' · Finalized '+displayHours(batch.expected.actualSeconds)));
              if(classification==='active') {
                progressBar(card,'Estimated progress from recorded labor',batch.expected.laborFraction);
                progressBar(card,'Confirmed checklist progress',batch.confirmed.laborFraction);
                const expected=batch.expected.laborFraction,confirmed=batch.confirmed.laborFraction;
                if(expected!=null&&confirmed!=null)card.append(el('p','Confirmed progress is '+
                  (Math.abs(confirmed-expected)<=.05?'approximately aligned with':confirmed>expected?'ahead of':'behind')+' estimated progress from labor.'));
                card.append(el('p','Estimated labor remaining · '+displayHours(batch.remaining.seconds)));
              }
              card.append(el('p','Current estimate '+displayHours(batch.currentForecast?.seconds)+
                ' · Original '+displayHours(batch.originalForecast?.seconds)+
                (classification==='completed'?' · Comparable variance '+displayHours(batch.variance.finalizedRevisedVariance)+
                  (batch.variance.finalizedRevisedFraction==null?'':' ('+pct(batch.variance.finalizedRevisedFraction)+')'):'')+
                (batch.evidence.pending?' · Labor awaits review':batch.currentForecast?.seconds==null?' · Forecast incomplete or unavailable':'')));
              card.append(button('Open batch',()=>showAdminTab('outstandingProduction',{batchId:batch.batchId}),notice));
              section.append(card);
            }
            const box=detail(batch.product+' · '+(batch.schedule.cookDate||'Schedule pending')+' · '+summary(batch));section.append(box);
            const fallback=render(batch,{detailed:false});box.append(fallback);
            box.addEventListener('toggle',async()=>{
              if(!box.open||box.dataset.loaded)return;
              box.dataset.loaded='true';
              try {const detail=(await json('/admin/outstanding-production/batches/'+batch.batchId,null,true)).progress;
                const view=render(detail), coverage=detail.requirements.filter(row=>row.reviewedLaborSeconds!=null||row.attributedSeconds!==null).length;
                view.prepend(el('p','Requirement attribution coverage '+coverage+' / '+detail.requirements.length+' · Final confirmation '+(detail.confirmed.completedAt||'Unknown')));
                fallback.replaceWith(view);
              }catch(error){box.append(el('p',error.message));delete box.dataset.loaded;}
            });
          }
          (classification==='administrative_or_unresolved_closure'?analysis:output).append(section);
        }
        if(page>1)output.append(button('Previous Batches',()=>load(page-1),notice));
        if(page*20<model.total)output.append(button('Next Batches',()=>load(page+1),notice));
      }catch(error){if(token===sequence)notice.textContent=error.message;}
    }
    filters.append(button('Apply Performance Filters',()=>load(),notice),button('Reset Filters',()=>{
      for(const [key,input] of Object.entries(fields))if(key!=='from'&&key!=='to')input.value='';
      order.value='';presets.value='30';dates();return load();
    },notice));
    notice.before(el('p','Reporting uses the current scheduled cook date in Central Time.'));
    await load();
  }
  return {render,card,employee,admin,planning,performance,summary,hours,pct};
})();
