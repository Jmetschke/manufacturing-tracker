window.FacilityTasks=(()=>{
  const model=window.FacilityTaskModel;
  let catalog=[],employees=[];
  const rows=()=>document.getElementById('scheduleTaskRows');
  const el=(tag,text,cls)=>{const node=document.createElement(tag);if(text!=null)node.textContent=text;if(cls)node.className=cls;return node;};
  function button(text,action){const node=el('button',text);node.type='button';node.onclick=action;return node;}
  function field(parent,label,control){const wrap=el('label',label,'facility-task-field');wrap.append(control);parent.append(wrap);return control;}
  async function api(path,method='GET',body){
    const request=document.body.dataset.appShell==='admin'?adminFetch:fetch;
    const response=await request(path,{method,headers:{'Content-Type':'application/json'},...(body?{body:JSON.stringify(body)}:{})});
    const data=await response.json();if(!response.ok)throw Error(data.message||'Facility task request failed.');return data;
  }
  function refreshOptions(){
    for(const row of rows()?.querySelectorAll('.facility-task-row')||[])row.refreshCatalog();
  }
  async function load(){
    const [tasks,people]=await Promise.all([api('/admin/facility-tasks'),api('/admin/employees')]);
    catalog=tasks;employees=people;refreshOptions();
  }
  function renderManager(){
    const panel=document.getElementById('facilityTaskCatalogPanel');panel.replaceChildren();
    const status=el('p');status.setAttribute('role','status');
    const form=el('div',null,'facility-catalog-row'),name=el('input');name.placeholder='New facility task';name.setAttribute('aria-label','New facility task');
    async function change(path,method,body){
      try{catalog=await api(path,method,body);refreshOptions();renderManager();}
      catch(error){status.textContent=error.message;}
    }
    form.append(name,button('Add to List',()=>change('/admin/facility-tasks','POST',{name:name.value})));
    panel.append(form,status);
    for(const task of catalog.filter(row=>!row.archived)){
      const row=el('div',null,'facility-catalog-row'),input=el('input');input.value=task.name;input.setAttribute('aria-label','Rename '+task.name);
      row.append(input,button('Rename',()=>change('/admin/facility-tasks/'+task.id,'PUT',{name:input.value,revision:task.revision})),
        button('Archive',()=>{if(confirm('Remove '+task.name+' from the reusable list? Scheduled tasks will be preserved.'))change('/admin/facility-tasks/'+task.id,'DELETE',{revision:task.revision});}));
      panel.append(row);
    }
    if(!catalog.some(row=>!row.archived))panel.append(el('p','Add your first reusable facility task.'));
  }
  async function manage(){
    const panel=document.getElementById('facilityTaskCatalogPanel');panel.hidden=!panel.hidden;
    if(panel.hidden)return;
    panel.textContent='Loading facility task list…';
    try{await load();renderManager();}catch(error){panel.textContent=error.message;}
  }
  function add(task={}){
    const row=el('div',null,'facility-task-row');
    const original=structuredClone(task);
    const modern=task.facilityTask===true||!task.text;
    const id=task.facilityTaskId||(modern?crypto.randomUUID():null);
    let selectedId=task.facilityCatalogId||'',snapshotName=task.text||'';
    const top=el('div',null,'facility-task-fields');
    const selector=field(top,'Facility task',el('select'));
    selector.setAttribute('aria-label','Facility task');
    const name=field(top,'Custom task name',el('input'));name.value=snapshotName;
    name.placeholder='e.g. Kitchen deep cleaning';
    const saveCustom=button('Save to Task List',async()=>{
      try{
        const value=name.value.trim();const existing=catalog.find(row=>!row.archived&&row.name.toLowerCase()===value.toLowerCase());
        if(!existing)catalog=await api('/admin/facility-tasks','POST',{name:value});
        selectedId=(existing||catalog.find(row=>!row.archived&&row.name.toLowerCase()===value.toLowerCase())).id;
        snapshotName=value;refreshOptions();
        if(!document.getElementById('facilityTaskCatalogPanel').hidden)renderManager();
      }catch(error){status.textContent=error.message;}
    });
    const date=field(top,'Scheduled date',el('input'));date.type='date';date.value=task.scheduleDate||document.getElementById('schedule_edit_date').value;
    const hours=field(top,'Estimated person-hours',el('input'));hours.type='number';hours.min='0.01';hours.max='100000';hours.step='any';hours.value=task.totalHours||'';
    const days=field(top,'Number of days',el('input'));days.type='number';days.min='1';days.max='366';days.step='1';days.value=task.days||1;
    const employee=field(top,'Assigned employee (optional)',el('select'));
    let employeeId=task.facilityEmployeeId||null,employeeName=task.facilityEmployee||'';
    employee.onchange=()=>{employeeId=Number(employee.value)||null;employeeName=employees.find(person=>person.id===employeeId)?.name||'';};
    const notes=field(top,'Notes (optional)',el('textarea'));notes.rows=2;notes.maxLength=2000;notes.value=task.facilityNotes||'';
    const actions=el('div',null,'facility-task-actions');actions.append(saveCustom,button('Remove',()=>{
      if((task.completedDates?.length||task.facilityHistory?.length)&&!confirm('Remove this scheduled task and its recorded activity from this calendar date?'))return;
      row.remove();
    }));
    const breakdown=el('details',null,'facility-breakdown');breakdown.append(el('summary','Person-hours breakdown'));
    const assigned=el('div');breakdown.append(assigned);
    const status=el('p');status.setAttribute('role','status');
    function assignment(value={}){
      const line=el('div',null,'facility-assignment-row'),day=field(line,'Day',el('input')),person=field(line,'Employee',el('input')),amount=field(line,'Person-hours',el('input'));
      day.type='number';day.min='1';day.max=days.value;day.value=(value.dayIndex||0)+1;
      person.value=value.employee||'';person.setAttribute('list',ensureScheduleEmployeeDatalist().id);
      amount.type='number';amount.min='0';amount.step='any';amount.value=value.hours||'';
      line.append(button('Remove',()=>line.remove()));line.read=()=>({dayIndex:Number(day.value)-1,employee:person.value.trim(),hours:Number(amount.value)});
      assigned.append(line);
    }
    for(const value of task.assignments||[])assignment(value);
    breakdown.append(button('Add Person Hours',()=>assignment()));
    days.oninput=()=>{for(const line of assigned.children)line.querySelector('input[type=number]').max=days.value;};
    function options(){
      selector.replaceChildren(new Option('Custom one-time task',''));
      for(const item of catalog.filter(row=>!row.archived)){
        const label=item.id===selectedId&&snapshotName?snapshotName:item.name;
        selector.add(new Option(label,item.id));
      }
      if(selectedId&&!catalog.some(row=>!row.archived&&row.id===selectedId))selector.add(new Option(snapshotName||'Previously selected task',selectedId));
      selector.value=selectedId;
      name.parentElement.hidden=Boolean(selectedId);saveCustom.hidden=Boolean(selectedId);
      employee.replaceChildren(new Option('Unassigned',''));
      for(const person of employees.filter(row=>row.active!==0))employee.add(new Option(person.name,person.id));
      if(employeeId&&!employees.some(row=>row.active!==0&&row.id===employeeId))employee.add(new Option(employeeName||'Previously assigned employee',employeeId));
      employee.value=employeeId||'';
    }
    selector.onchange=()=>{
      selectedId=selector.value;snapshotName=catalog.find(row=>row.id===selectedId)?.name||name.value;
      name.value=snapshotName;options();
    };
    row.refreshCatalog=options;
    row.facilityRead=()=>{
      const text=(selectedId?snapshotName:name.value).trim();
      if(!text){if(hours.value||notes.value||employeeId||assigned.children.length)throw Error('Enter a facility task name.');return null;}
      if(!model.validDate(date.value)||!hours.validity.valid||((modern||Number(original.totalHours)>0)&&(!hours.value||Number(hours.value)<=0))||!days.validity.valid)throw Error('Enter a valid facility date, estimated person-hours and number of days.');
      const assignments=[...assigned.children].map(line=>line.read()).filter(entry=>entry.employee||entry.hours);
      if(assignments.some(entry=>!entry.employee||!Number.isInteger(entry.dayIndex)||entry.dayIndex<0||entry.dayIndex>=Number(days.value)||!Number.isFinite(entry.hours)||entry.hours<=0))throw Error('Enter valid person-hours breakdown entries.');
      return {...original,text,scheduleDate:date.value,totalHours:Number(hours.value),days:Number(days.value),assignments,
        ...(modern?{facilityTask:true,facilityTaskId:id,item:'',units:0,completedDates:original.completedDates||[],facilityActuals:original.facilityActuals||{},facilityHistory:original.facilityHistory||[]}:id?{facilityTaskId:id}:{}),
        facilityCatalogId:selectedId||null,facilityEmployeeId:employeeId,facilityEmployee:employeeName,facilityNotes:notes.value.trim()};
    };
    row.append(top,actions,breakdown,status);rows().append(row);options();return row;
  }
  function populate(tasks,archived=[]){
    rows().replaceChildren();
    const linked=document.getElementById('legacyLinkedTaskRows');linked.replaceChildren();
    for(const [index,task] of tasks.entries()){
      if(model.isFacility(task))add(task);else {addScheduleTask(task,1,'legacyLinkedTaskRows',true);linked.lastElementChild.dataset.originalTaskIndex=index;}
    }
    document.getElementById('legacyLinkedTaskPanel').hidden=!linked.children.length;
    const history=document.getElementById('facilityArchivedTasks');history.replaceChildren();history.hidden=!archived.length;
    if(archived.length){history.append(el('summary','Removed facility task records'));for(const task of archived)history.append(el('p',task.text+' · '+task.scheduleDate+' · '+Object.entries(task.facilityActuals||{}).map(([day,value])=>day+': '+value.hours+' person-hours').join(', ')));}
    document.getElementById('facilityTaskCatalogPanel').hidden=true;
    document.getElementById('facilityTaskCatalogStatus').textContent="";
    load().catch(error=>{document.getElementById('facilityTaskCatalogStatus').textContent=error.message;});
  }
  function values(){
    const facility=[...rows().children].map(row=>row.facilityRead()).filter(Boolean);
    const linked=getScheduleTaskValues('#legacyLinkedTaskRows > .schedule-task-row');
    const positions=[...document.querySelectorAll('#legacyLinkedTaskRows > .schedule-task-row')].filter(row=>row.querySelector('.schedule-task-input').value.trim()).map(row=>Number(row.dataset.originalTaskIndex));
    linked.forEach((task,index)=>facility.splice(Number.isFinite(positions[index])?Math.min(positions[index],facility.length):facility.length,0,task));
    return facility;
  }
  function activity(item,task,reload){
    const fieldset=el('div',null,'facility-task-activity'),checkbox=el('input');checkbox.type='checkbox';checkbox.checked=task.completed;
    field(fieldset,'Completed',checkbox);
    const actual=field(fieldset,'Actual person-hours',el('input'));actual.type='number';actual.min='0';actual.max='100000';actual.step='any';actual.placeholder='Unknown';actual.value=task.facilityActualHours??'';
    const message=el('small');message.setAttribute('role','status');
    let taskId=task.facilityTaskId,currentCompleted=Boolean(task.completed),pending;
    async function save(change){
      checkbox.disabled=true;saveHours.disabled=true;
      try{
        const key=JSON.stringify(change);if(pending?.key!==key)pending={key,id:crypto.randomUUID()};
        const result=await api('/schedule/facility-task-activity','PUT',{sourceDate:task.sourceScheduleDate,activeDate:task.activeDate,taskIndex:task.sourceTaskIndex,baseRevision:task.sourceRevision,taskId,taskName:task.text,requestId:pending.id,...change});pending=null;
        taskId=result.task.facilityTaskId;
        currentCompleted=result.task.completedDates.includes(task.activeDate);checkbox.checked=currentCompleted;
        item.classList.toggle('task-completed',checkbox.checked);
        message.textContent='Saved';
        await reload();
      }catch(error){message.textContent=error.message;checkbox.checked=currentCompleted;}
      finally{checkbox.disabled=false;saveHours.disabled=false;}
    }
    checkbox.onchange=()=>save({completed:checkbox.checked});
    const saveHours=button('Save Actual Hours',()=>{
      if(!actual.validity.valid){message.textContent='Enter valid person-hours.';return;}
      save({actualHours:actual.value===''?null:Number(actual.value)});
    });
    fieldset.append(saveHours,message);item.append(fieldset);
    if(task.facilityNotes)item.append(el('p',task.facilityNotes));
    if(task.facilityEmployee)item.append(el('small','Assigned: '+task.facilityEmployee));
    if(task.facilityHistory?.length){const audit=el('details');audit.append(el('summary','Facility activity history'));for(const event of task.facilityHistory){const changes=[event.completed===undefined?null:event.completed?'Completed':'Reopened',event.actualHours===undefined?null:event.actualHours===null?'Actual labor marked unknown':event.actualHours+' actual person-hours'].filter(Boolean);audit.append(el('p',event.date+' · '+event.actor+' · '+changes.join(' · ')+' · '+event.recordedAt));}item.append(audit);}
    item.classList.toggle('task-completed',checkbox.checked);
  }
  function project(task,row,index,create,emit){
    model.plannedDays(task,row.schedule_date).forEach((day,dayIndex)=>{
      const base=create(task,row,'tasks',index,day.date,dayIndex,{neededHours:day.hours,remainingHours:null});
      if(!day.assignments.length)emit(day.date,base);
      else for(const assignment of day.assignments)emit(day.date,{...base,neededHours:assignment.hours,employee:assignment.name,hours:assignment.name?assignment.hours:0});
    });
  }
  return {add,populate,values,manage,activity,project};
})();
