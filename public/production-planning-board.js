window.ProductionPlanning=(()=>{
  const P=window.BatchLaborPlanning,{el,h,metric,shift,today,short,api}=P;
  let activeDate,revision=0,collapsed=false,period='weekly',extendedThrough=null;
  const button=(text,run)=>{const b=el('button',text);b.type='button';b.onclick=run;return b;};
  function field(parent,label,type,values){const input=el(values?'select':'input');input.setAttribute('aria-label',label);if(values)for(const [value,text] of values)input.add(new Option(text,value));else input.type=type;parent.append(input);return input;}
  async function open(date=activeDate||today()){
    activeDate=date;const sequence=++revision,panel=document.getElementById('productionCapacityPanel'),heading=el('div',null,'planning-heading'),toolbar=el('div',null,'planning-toolbar'),summary=el('div',null,'planning-summary-metrics'),filters=el('div',null,'planning-filters'),status=el('p','Loading labor requirements…','planning-message'),board=el('div',null,'production-planning-board');status.setAttribute('role','status');heading.append(el('h3','Capacity & Production Planning'),button('Detailed capacity tools',()=>ProductionCapacity.open(date)));panel.replaceChildren(heading,toolbar,summary,filters,status,board);
    const start=field(toolbar,'Planning start date','date');start.value=date;const view=field(toolbar,'Capacity range','select',[['daily','Day'],['weekly','Week'],['extended','Extended range']]);view.value=period;const end=field(toolbar,'Capacity through','date');end.value=extendedThrough||shift(date,13);end.hidden=period!=='extended';toolbar.append(button('‹ Previous',()=>open(shift(date,-1))),button('Today',()=>open(today())),button('Next ›',()=>open(shift(date,1))));start.onchange=()=>open(start.value);view.onchange=()=>{period=view.value;open(date);};end.onchange=()=>{extendedThrough=end.value;open(date);};
    const product=field(filters,'Filter product','search');product.placeholder='Product';const batch=field(filters,'Filter batch','search');batch.placeholder='Batch';const process=field(filters,'Filter process','select',[['','All processes'],['cooking','Cooking'],['postCookingProcessing','Post Cooking Processing'],['packaging','Packaging'],['sealed','Sealed'],['counted','Counted'],['finalCountEnteredMetrc','Final Count in METRC']]);const priority=field(filters,'Filter priority','select',[['','All priorities'],['1','High'],['2','Normal'],['3','Low']]);const kind=field(filters,'Filter estimate status','select',[['','All work'],['missing','Missing estimates'],['known','Known estimates'],['confirmation','Completion unconfirmed']]);const statusFilter=field(filters,'Filter work status','select',[['','All statuses'],['overdue','Overdue'],['unscheduled','Unscheduled'],['scheduled','Scheduled']]);
    const through=period==='daily'?date:period==='weekly'?shift(date,6):end.value,rangeEnd=[shift(date,4),through].sort().at(-1);if(!through||through<date||Date.parse(rangeEnd)-Date.parse(date)>41*86400000){status.textContent='Choose a date range of up to 42 days.';return;}
    let data,drag=null,saving=false;
    const matches=row=>(!product.value||row.product.toLowerCase().includes(product.value.toLowerCase()))&&(!batch.value||row.batchId.includes(batch.value)||String(row.batchNumber??'')===batch.value)&&(!process.value||row.processKey===process.value)&&(!priority.value||row.priority===Number(priority.value))&&(!kind.value||kind.value==='missing'&&row.hours==null||kind.value==='known'&&row.hours!=null||kind.value==='confirmation'&&row.completionUnconfirmed);
    async function drop(destination){
      if(!drag||saving)return;
      const source=drag;drag=null;if(source.date===destination)return;
      saving=true;status.textContent='Saving scheduling change…';
      try{
        const model=await api('/'+source.row.batchId+'?from='+date),line=model.rows.find(row=>row.id===source.row.requirementId);
        if(!line)throw Error('The process changed. Refresh the board.');
        let edit;
        if(source.seconds==null){
          if(!line.canMoveUnknown)throw Error(line.reason||'The estimate changed. Refresh the board.');
          edit={id:line.id,moveUnknown:{from:source.date,to:destination}};
        }else{
          if(line.locked)throw Error(line.reason||'This process cannot be rescheduled. Open the batch for review.');
          const available=source.date?P.dateMap(line.allocations).get(source.date)||0:Math.max(0,line.remainingSeconds-line.allocations.reduce((sum,row)=>sum+row.seconds,0));
          if(available<=.05||Math.abs(available-source.seconds)>.1)throw Error('The current labor allocation changed. Refresh the board before moving it.');
          edit={id:line.id,allocations:P.moveRows(line.allocations,source.date,destination,available)};
        }
        await api('/'+model.id,{token:model.token,requestId:crypto.randomUUID(),processes:[edit]});
        if(sequence===revision)await load();
      }catch(error){status.textContent=error.message;}
      finally{saving=false;}
    }
    function clearTargets(){for(const target of board.querySelectorAll('.planning-drop'))target.classList.remove('planning-drop');}
    function makeColumn(day){
      const column=el('section',null,'planning-column'),head=el('div',null,'planning-column-fixed'),body=el('div',null,'planning-column-body');
      const destination=day?.date||null;column.dataset.date=destination||'pool';column.append(head,body);
      if(day){column.dataset.dateTint=P.dateTint(day.date);P.poolContent(head,day,day.scheduled);head.classList.add('planning-day-heading');}
      else{head.append(el('strong','Outstanding work'),button(collapsed?'Expand':'Collapse',()=>{collapsed=!collapsed;renderBoard();}));}
      column.addEventListener('dragover',event=>{if(drag&&!saving&&drag.date!==destination){event.preventDefault();event.dataTransfer.dropEffect='move';column.classList.add('planning-drop');}});
      column.addEventListener('dragleave',event=>{if(!event.relatedTarget||!column.contains(event.relatedTarget))column.classList.remove('planning-drop');});
      column.addEventListener('drop',event=>{if(!drag||saving)return;event.preventDefault();clearTargets();void drop(destination);});
      board.append(column);return body;
    }
    function taskCard(row,source,amount,state){
      const card=el('article',null,'planning-task-card');card.dataset.status=state;card.dataset.batchId=row.batchId;card.dataset.requirementId=row.requirementId;
      const label=el('strong',row.product),name=el('span',row.name,'planning-task-name'),batchLabel=el('small',row.batchNumber!=null?'Batch '+row.batchNumber:'Batch '+row.batchId.slice(0,8),'planning-task-batch'),bottom=el('div',null,'planning-task-bottom');
      bottom.append(batchLabel,el('b',amount==null?'Missing Estimate':h(amount)));
      if(state==='confirmation'||row.blocked?.some(reason=>/exceeds remaining/i.test(reason)))bottom.append(el('small',state==='confirmation'?'Confirm completion':'Review allocation','planning-task-alert'));
      card.append(label,name,bottom);card.title=[row.product,batchLabel.textContent,row.name,amount==null?'Missing Estimate':h(amount),row.rateProvenance?.label,row.priority===1?'High priority':null,...(row.blocked||[])].filter(Boolean).join(' · ');
      card.tabIndex=0;card.setAttribute('role','button');const show=()=>{if(!drag&&!saving)P.openBatch(row.batchId,source||date,()=>load());};card.onclick=show;card.onkeydown=e=>{if(e.key==='Enter'||e.key===' '){e.preventDefault();show();}};
      if(row.processKey&&(amount==null||amount>0)&&!row.completed&&!row.pending&&!row.completionUnconfirmed){
        card.draggable=true;
        card.ondragstart=event=>{if(saving||event.target.closest('button,input,select,a,textarea')){event.preventDefault();return;}drag={row,date:source,seconds:amount==null?null:amount*3600};event.dataTransfer.effectAllowed='move';event.dataTransfer.setData('text/plain',JSON.stringify({batchId:row.batchId,requirementId:row.requirementId,date:source}));card.classList.add('planning-dragging');};
        card.ondragend=()=>{card.classList.remove('planning-dragging');drag=null;clearTargets();};
      }
      return card;
    }
    function renderBoard(){if(!data||drag)return;board.replaceChildren();board.classList.toggle('pool-collapsed',collapsed);const pool=makeColumn(null),visible=data.days.slice(0,5),columns=new Map(visible.map(day=>[day.date,makeColumn(day)]));let poolCount=0;for(const row of data.workload.rows.filter(row=>!row.completed&&matches(row))){if(!row.processKey)continue;for(const scheduled of row.scheduled){const state=scheduled.date<today()?'overdue':'scheduled',amount=scheduled.hours==null?null:scheduled.committedHours,kindState=amount==null?'missing':state;if(statusFilter.value&&statusFilter.value!==state)continue;if(columns.has(scheduled.date))columns.get(scheduled.date).append(taskCard(row,scheduled.date,amount,kindState));else if(scheduled.date<date&&state==='overdue'){pool.append(taskCard(row,scheduled.date,amount,kindState));poolCount++;}}
        if((!statusFilter.value||statusFilter.value==='unscheduled')&&(row.unallocatedHours>1e-8||row.unscheduledUnknown||row.completionUnconfirmed)){pool.append(taskCard(row,null,row.unallocatedHours,row.completionUnconfirmed?'confirmation':row.unallocatedHours==null?'missing':'unscheduled'));poolCount++;}}
      if(!poolCount)pool.append(el('small','No matching outstanding work.'));for(const column of columns.values())if(!column.children.length)column.append(el('small','No matching work.'));}
    for(const field of [product,batch,process,priority,kind,statusFilter])field.addEventListener('input',renderBoard);
    async function load(){try{data=await api('/board?'+new URLSearchParams({from:date,to:rangeEnd}));if(sequence!==revision)return;const days=data.days.filter(day=>day.date<=through),total=key=>days.every(day=>day[key]!=null)?days.reduce((sum,day)=>sum+day[key],0):null,available=total('available'),scheduled=total('scheduled'),shortages=days.reduce((sum,day)=>sum+(day.available==null?0:Math.max(0,day.scheduled-day.available)),0),complete=days.every(day=>day.complete);summary.replaceChildren(metric('Scheduled employees',h(total('gross'))),metric('Vault',h(total('vault'))),metric('Other unavailable',h(total('otherUnavailable'))),metric('Net capacity',h(available),complete?'':'Incomplete availability'),metric('Production scheduled',h(total('production'))),metric('Facility labor',h(total('facility'))),metric('Unscheduled',h(data.workload.summary.unscheduledHours)),metric('Remaining capacity',available!=null&&complete?h(available-scheduled):'—',null,available!=null&&available<scheduled?'shortage':'available'),metric('Known shortages',h(shortages),null,shortages?'shortage':''),metric('Missing estimates',String(data.workload.summary.unknownProcesses)));status.textContent='';renderBoard();}catch(error){if(sequence===revision)status.textContent=error.message;}}
    await load();
  }
  return {open};
})();
