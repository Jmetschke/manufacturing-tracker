window.ProductionCapacity = (() => {
  const path='/admin/production-capacity', weekdays=['Sunday','Monday','Tuesday','Wednesday','Thursday','Friday','Saturday'];
  const groups={shifts:'Working shifts',breaks:'Breaks',commitments:'Non-production commitments',absences:'Absences'};
  const node=(tag,value)=>{const el=document.createElement(tag); if(value!=null) el.textContent=value; return el;};
  const fmt=value=>value==null?'Unknown':Number(value).toLocaleString(undefined,{maximumFractionDigits:2})+' h';
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:document.body.dataset.appLocation==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const shift=(date,days)=>new Date(Date.parse(date)+days*86400000).toISOString().slice(0,10);
  const sunday=date=>shift(date,-new Date(date).getUTCDay());
  const first=panel=>document.getElementById(panel);
  const id=()=>crypto.randomUUID();
  const retained=new Map();
  async function api(url,body) {
    const response=await adminFetch(path+url,body ? {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify(body),signal:AbortSignal.timeout(25000)}
      : {cache:'no-store',signal:AbortSignal.timeout(25000)});
    const value=await response.json().catch(()=>null);
    if(!response.ok || !value) throw new Error(value?.message || 'Availability or demand request failed.');
    return value;
  }
  async function write(url,body) {
    const fingerprint=JSON.stringify([url,body]);
    if(!retained.has(fingerprint)) retained.set(fingerprint,id());
    const result=await api(url,{...body,requestId:retained.get(fingerprint)});
    retained.delete(fingerprint);
    return result;
  }
  const range=(from,to)=>'?'+new URLSearchParams({from,to});
  function button(label,run,status) {
    const element=node('button',label); element.type='button';
    element.onclick=async event=>{
      event.stopPropagation();
      element.disabled=true;
      try{await run();}catch(error){status.textContent=error.message;}finally{element.disabled=false;}
    };
    return element;
  }
  function field(parent,label,type,values,initial) {
    const wrap=node('label',label), input=node(values?'select':type==='textarea'?'textarea':'input');
    input.setAttribute('aria-label',label);
    if(values) for(const [value,name] of values) input.add(new Option(name,value));
    else if(type!=='textarea') input.type=type;
    if(type==='number') input.step='any';
    if(type==='checkbox') input.checked=Boolean(initial);
    else if(initial!=null || !values) input.value=initial??'';
    wrap.append(input); parent.append(wrap); return input;
  }
  function detail(title) {
    const element=node('details'); element.append(node('summary',title)); return element;
  }
  function list(values) {
    const el=node('ul'); for(const value of values) el.append(node('li',value)); return el;
  }
  function grid() { const el=node('div');el.className='capacity-grid';return el; }
  function status() { const el=node('p');el.setAttribute('role','status');return el; }
  function intervals(parent,value={}, kinds=Object.keys(groups)) {
    const block=grid(), fields={};
    for(const kind of kinds) fields[kind]=field(block,groups[kind],'textarea',null,
      (value[kind]||[]).map(interval=>interval.start+'-'+interval.end).join('\n'));
    parent.append(block);
    return ()=>Object.fromEntries(Object.entries(fields).map(([kind,input])=>[kind,input.value.split('\n').filter(line=>line.trim()).map(raw=>{
      const parts=raw.trim().match(/^(\d\d:\d\d)\s*[-–]\s*(\d\d:\d\d)$/);
      if(!parts) throw new Error('Enter intervals as HH:MM-HH:MM, one per line.');
      return {start:parts[1],end:parts[2]};
    })]));
  }
  const help='Advanced intervals use facility-local time. Enter one HH:MM-HH:MM interval per line. Use 26:00 for 2 a.m. the next day.';
  const asMinutes=value=>Number(value.slice(0,2))*60+Number(value.slice(3));
  const asTime=minutes=>String(Math.floor(minutes/60)).padStart(2,'0')+':'+String(minutes%60).padStart(2,'0');
  const timeLabel=value=>((Math.floor(asMinutes(value)/60)%12)||12)+value.slice(2)+' '+(asMinutes(value)<720?'AM':'PM');
  const timeOptions=Array.from({length:96},(_,index)=>asTime(index*15));
  function vaultFields(parent,value={},inherit=false) {
    const choices=[...(inherit?[['inherit','Use recurring designation']]:[]),['none','Production (no Vault time)'],['all','Vault · Full shift'],['half','Vault · Half shift'],['custom','Vault · Custom hours']];
    const initial=Object.hasOwn(value,'vault')?(value.vault?.mode||'none'):(inherit?'inherit':'none');
    const mode=field(parent,'Work designation','select',choices,initial);
    const hours=field(parent,'Vault hours','number',null,value.vault?.hours);
    hours.min='0.25';hours.max='24';hours.step='0.25';
    const update=()=>{hours.parentElement.hidden=mode.value!=='custom';};mode.onchange=update;update();
    return ()=>{
      if(mode.value==='inherit')return {};
      if(mode.value==='none')return inherit?{vault:null}:{};
      return {vault:{mode:mode.value,...(mode.value==='custom'?{hours:hours.valueAsNumber}:{})}};
    };
  }
  function weeklyDay(parent, value={}, message, inherit=false) {
    const dayOff=field(parent,'Scheduled day off','checkbox',null,!value.shifts?.length);
    const body=node('div'), shifts=node('div'), summary=node('output'), rows=[];
    parent.append(body);
    body.append(shifts);
    function update() {
      body.hidden=dayOff.checked;
      const minutes=rows.reduce((sum,row)=>sum+row.minutes(),0);
      summary.textContent='Scheduled shift duration · '+fmt(dayOff.checked?0:minutes/60);
    }
    function addShift(value={start:'08:00',end:'16:30'}) {
      const block=grid();
      shifts.append(block);
      const time=(label,initial)=>field(block,label,'select',
        [...new Set([...timeOptions,initial])].sort().map(value=>[value,timeLabel(value)]),initial);
      const start=time('Shift start',value.start), end=time('Shift end',asTime(asMinutes(value.end)%1440));
      const overnight=field(block,'Ends the next day','checkbox',null,asMinutes(value.end)>=1440);
      const row={read:()=>({start:start.value,end:asTime(asMinutes(end.value)+(overnight.checked?1440:0))}),
        minutes:()=>Math.max(0,asMinutes(end.value)+(overnight.checked?1440:0)-asMinutes(start.value))};
      rows.push(row);
      start.onchange=end.onchange=()=>{overnight.checked=end.value<=start.value;update();};
      overnight.onchange=update;
      block.append(button('Remove shift',()=>{rows.splice(rows.indexOf(row),1);block.remove();update();},message));
      update();
    }
    for(const shift of value.shifts || []) addShift(shift);
    dayOff.onchange=()=>{if(!dayOff.checked && !rows.length) addShift();update();};
    body.append(button('Add another shift',()=>addShift(),message),summary);
    const breaks=field(body,'Total daily break','select',[
      ['0','No break'],...Array.from({length:24},(_,i)=>[String((i+1)*10),((i+1)*10)+' minutes']),
      ['timed','Use exact break times']
    ],value.breakMinutes ?? (value.breaks?.length?'timed':'0'));
    const readVault=vaultFields(body,value,inherit);
    const advanced=detail('Advanced deductions and exact break times');
    const read=intervals(advanced,value,['breaks','commitments','absences']);
    body.append(advanced);
    update();
    return ()=>{
      if(dayOff.checked) return {shifts:[]};
      if(!rows.length) throw new Error('Add a shift or select Scheduled day off.');
      const deductions=read();
      if(breaks.value!=='timed') deductions.breaks=[];
      return {...deductions,...readVault(),shifts:rows.map(row=>row.read()),
        ...(breaks.value==='timed'?{}:{breakMinutes:Number(breaks.value)})};
    };
  }
  const facilityLabel=value=>!value?'':value.mode==='closed'?'Facility closed':value.mode==='half'?'Facility half day · individual hours':(value.mode==='fixed'?'Facility half day':'Custom facility hours')+' · '+value.start+'–'+value.end;
  function facilityEditor(parent,date,reload){
    const section=detail('Facility Schedule Overrides'),message=status(),form=grid(),listHost=node('div'),preview=node('div');
    section.append(message,form,preview,listHost);parent.append(section);
    const from=field(form,'Override start date','date',null,date),to=field(form,'Override end date','date',null,date);
    const mode=field(form,'Facility override type','select',[['fixed','Half day · fixed facility hours'],['closed','Mandatory day off / facility closed'],['half','Half day · 50% individual hours'],['custom','Custom facility operating hours']]);
    const start=field(form,'Facility opens','time',null,'07:00'),end=field(form,'Facility closes','time',null,'11:00');
    const reason=field(form,'Facility override reason','text'),reviewer=field(form,'Reviewing administrator (optional)','text');
    let editing=null,employeeEnds={};
    function toggle(){start.parentElement.hidden=end.parentElement.hidden=!['fixed','custom'].includes(mode.value);preview.replaceChildren();}
    mode.onchange=()=>{employeeEnds={};toggle();};toggle();
    function populate(row){editing=row;from.value=row.from_date;to.value=row.to_date;mode.value=row.payload.mode;
      start.value=row.payload.start||'07:00';end.value=row.payload.end||'11:00';reason.value=row.payload.reason||'';employeeEnds=row.payload.employeeEnds||{};toggle();section.open=true;}
    function payload(deleted=false){return {from:from.value,to:to.value,mode:mode.value,start:start.value,end:end.value,reason:reason.value,reviewer:reviewer.value,employeeEnds,
      ...(editing?{overrideId:editing.override_id,revision:editing.revision}:{}),deleted};}
    async function review(deleted=false){
      const submitted=payload(deleted),plan=await api('/facility-overrides/preview',submitted);preview.replaceChildren();
      preview.append(node('h4',deleted?'Preview removal':'Preview facility availability'));
      for(const day of plan.preview){
        const total=day.employees.reduce((sum,row)=>sum+(row.net??0),0),block=detail(day.date+' · '+fmt(total)+' known available');block.open=plan.preview.length===1;
        for(const person of day.employees){const line=node('div');line.append(node('p',person.name+' · '+fmt(person.before)+' → '+fmt(person.net)));
          if(!deleted&&mode.value==='half'&&person.facilityRetainedUntil&&person.net!=null&&person.gross>0){
            const ending=new Intl.DateTimeFormat('en-GB',{timeZone:document.body.dataset.appLocation==='NY'?'America/New_York':'America/Chicago',hour:'2-digit',minute:'2-digit',hourCycle:'h23'}).format(new Date(person.facilityRetainedUntil));
            const adjust=field(line,'Retained shift end · '+person.name+' · '+day.date,'time',null,ending);
            adjust.onchange=()=>{employeeEnds={...employeeEnds,[day.date]:{...employeeEnds[day.date],[person.id]:adjust.value}};confirmation.checked=false;save.disabled=true;message.textContent='Preview the edited facility hours again before saving.';};
          }
          block.append(line);}
        preview.append(block);}
      const confirmation=field(preview,'Confirm facility override changes','checkbox');
      const save=button(deleted?'Delete Facility Override':'Save Facility Override',async()=>{
        if(!confirmation.checked||JSON.stringify(submitted)!==JSON.stringify(payload(deleted)))throw Error('Preview and confirm the current override before saving.');
        await write('/facility-overrides',{...submitted,confirmed:true,token:plan.token});calendarData=null;await reload();
      },message);save.disabled=true;confirmation.onchange=()=>{save.disabled=!confirmation.checked;};preview.append(save);
    }
    form.append(button('Preview Facility Override',()=>review(),message),button('New Facility Override',()=>{editing=null;from.value=to.value=date;reason.value='';employeeEnds={};mode.value='fixed';toggle();},message));
    section.addEventListener('toggle',async()=>{if(!section.open)return;try{const data=await api('/facility-overrides');listHost.replaceChildren(node('h4','Existing facility overrides'));
      for(const row of data.overrides){const card=node('div');card.append(node('p',row.from_date+' – '+row.to_date+' · '+facilityLabel(row.payload)+(row.payload.reason?' · '+row.payload.reason:'')),
        button('Edit Facility Override',()=>populate(row),message),button('Remove Facility Override',()=>{populate(row);return review(true);},message));listHost.append(card);}
      if(!data.overrides.length)listHost.append(node('p','No facility overrides.'));}catch(error){message.textContent=error.message;}});
  }
  function availabilityRow(employee) {
    const planned=employee.employeeAbsent?'Absent · '+fmt(employee.scheduledWorking)+' scheduled working time'
      : employee.halfDayAbsence?'Half-day absence · '+employee.halfDayAbsence+' portion available':!employee.configured?'Schedule unconfigured': employee.gross===0?'Scheduled day off':fmt(employee.gross)+' scheduled';
    return employee.name+(employee.facility?' · '+facilityLabel(employee.facility):'')+(employee.active?'':' · Retired')+' · '+(employee.driving?'Driving · '+fmt(employee.drivingHours)+' deducted · ':'')+(employee.vault?'Vault · '+fmt(employee.vaultHours)+' deducted · ':'')+planned+' · '+fmt(employee.net)+' available'+
      (employee.warnings.length?' · '+employee.warnings.join(' '):'');
  }
  let staffDate, staffVersion=0, staffMode='weekly', staffFilter='',visibilityOpen=false, editorOpen=false;
  const visibilityKey=()=>`manufacturing.employeeVisibility.${document.body.dataset.appLocation||'local'}`;
  function hiddenEmployees(){try{return new Set(JSON.parse(localStorage.getItem(visibilityKey())||'[]').map(String));}catch{return new Set();}}
  function saveHiddenEmployees(hidden){localStorage.setItem(visibilityKey(),JSON.stringify([...hidden]));}
  function availabilityCalendar(parent,result,date,selectedEmployee,message) {
    const hidden=hiddenEmployees(),active=result.people.filter(person=>person.active);
    const people=active.filter(person=>!hidden.has(String(person.id)) && (!staffFilter || String(person.id)===staffFilter));
    const total=(rows,key='net')=>{
      const known=rows.filter(row=>row[key]!=null&&row.net!=null);
      return fmt(known.length?known.reduce((sum,row)=>sum+row[key],0):rows.length?null:0)+(known.length!==rows.length?' · incomplete':'');
    };
    const rows=day=>day.employees.filter(person=>people.some(row=>row.id===person.id));
    const allRows=day=>day.employees.filter(person=>person.active);
    const refresh=()=>availability(date,selectedEmployee);
    const edit=(person,day)=>{
      const dialog=node('dialog'), form=grid(), feedback=status();
      dialog.className='availability-dialog';dialog.setAttribute('aria-label','Daily employee availability');
      const records=result.events.filter(row=>row.employee_id===person.id);
      const recurring=records.find(row=>row.kind==='weekly'&&row.effective_date<=day.date)?.payload?.[new Date(day.date).getUTCDay()];
      const prior=records.find(row=>row.kind==='exception'&&row.effective_date===day.date)?.payload;
      dialog.append(node('h3',person.name+' · '+day.date),node('p',availabilityRow(person)),
        node('p','Recurring schedule · '+(recurring?.shifts?.map(row=>row.start+'–'+row.end).join(', ')||'No scheduled shifts')),
        node('p','Date adjustment · '+(prior?.calendarAdjustment?.action||prior?.mode||'None')+
          (prior?.halfDayAbsence?' · '+prior.halfDayAbsence+' portion available':'')+
          (prior?.calendarAdjustment?.reason?' · '+prior.calendarAdjustment.reason:'')+
          (prior?.shifts?.length?' · '+prior.shifts.map(row=>row.start+'–'+row.end).join(', '):'')+
          (prior?.breakMinutes?' · '+prior.breakMinutes+' minute break':'')),form);
      const action=field(form,'Daily adjustment','select',[['absent','Full Day Absent'],['half','Half Day Absent'],['corrected','Corrected Hours'],['vault','Vault designation'],['restore','Restore Normal Schedule']]);
      const half=field(form,'Available portion','select',[['first','First half'],['second','Second half']]);
      const notes=field(form,'Reason or note','text'), reviewer=field(form,'Reviewing administrator (optional)','text');
      let draft=prior?.mode==='replace'?prior:recurring;
      if(prior?.mode==='adjust'){
        draft=Object.fromEntries(Object.keys(groups).map(kind=>[kind,[...(recurring?.[kind]||[]),...(prior[kind]||[])]]));
        if(recurring?.breakMinutes||prior.breakMinutes)draft.breakMinutes=(recurring?.breakMinutes||0)+(prior.breakMinutes||0);
      }
      draft={...draft};delete draft.vault;if(Object.hasOwn(prior||{},'vault'))draft.vault=prior.vault;
      const corrected=node('div'),read=weeklyDay(corrected,draft,feedback,true),vaultControls=grid(),readVault=vaultFields(vaultControls,prior||{},true);
      dialog.append(corrected,vaultControls,feedback);
      const payload=()=>({kind:'calendar',date:day.date,employeeIds:[person.id],action:action.value,availablePortion:half.value,notes:notes.value,reviewer:reviewer.value,...(action.value==='corrected'?{payload:read()}:action.value==='vault'?{...readVault(),vaultInherit:!Object.hasOwn(readVault(),'vault')}:{})});
      let reviewed,token;
      const save=button('Save Changes',async()=>{if(JSON.stringify(payload())!==reviewed)throw Error('Preview the current adjustment first.');await write('/availability',{...payload(),token,confirmed:true});calendarData=null;dialog.close();await refresh();},feedback);
      save.disabled=true;
      const update=()=>{half.parentElement.hidden=action.value!=='half';corrected.hidden=action.value!=='corrected';vaultControls.hidden=action.value!=='vault';reviewed=null;save.disabled=true;};
      action.onchange=update;update();
      dialog.append(button('Preview adjusted availability',async()=>{const data=payload(),plan=await api('/availability/preview',data);reviewed=JSON.stringify(data);token=plan.token;feedback.textContent='Effective available labor · '+fmt(plan.preview[0].days[0].net);save.disabled=false;},feedback),save,button('Cancel',()=>dialog.close(),feedback));
      dialog.addEventListener('close',()=>dialog.remove());document.body.append(dialog);dialog.showModal();
    };
    const cell=(person,day)=>{
      const control=button(fmt(person.net),()=>edit(person,day),message);
      control.setAttribute('aria-label','Edit availability for '+person.name+' on '+day.date);
      const label=person.facility?.mode==='closed'?'Facility closed':person.employeeAbsent?'Absent':person.halfDayAbsence?'Half absent':person.driving?'Driving':person.vault?'Vault':!person.configured?'Unconfigured':person.gross===0?'Off':'Production';
      control.dataset.availabilityState=label.toLowerCase().replaceAll(' ','-');
      control.append(node('small',label+(person.vaultHours>0?' · '+fmt(person.vaultHours)+' Vault':'')));if(day.facility)control.title=facilityLabel(day.facility);return control;
    };
    const full=result.dates.flatMap(allRows),summary=node('div');summary.className='availability-totals';
    for(const [label,key] of [['Scheduled hours','gross'],['Vault hours','vaultHours'],['Other unavailable','otherUnavailableHours'],['Net production hours','net']]){const item=node('div');item.append(node('small',label),node('strong',total(full,key)));summary.append(item);}
    parent.append(summary,node('p','Totals include all active employees. Scheduled hours include breaks; other unavailable hours include breaks, absences, driving and other commitments.'));
    const host=node('div');host.className='availability-calendar';parent.append(host);
    if(staffMode==='weekly'){
      const table=node('table'),head=node('tr');head.append(node('th','Employee'));
      for(const day of result.dates){const th=node('th',new Date(day.date+'T12:00:00Z').toLocaleDateString(undefined,{weekday:'short',month:'numeric',day:'numeric',timeZone:'UTC'}));th.title=day.date;head.append(th);}table.append(head);
      for(const [label,key] of [['Scheduled','gross'],['Vault','vaultHours'],['Other unavailable','otherUnavailableHours'],['Daily total','net']]){const row=node('tr');row.className='availability-total-row';row.append(node('th',label));for(const day of result.dates)row.append(node('td',total(allRows(day),key)));table.append(row);}
      for(const person of people){const row=node('tr');row.append(node('th',person.name));for(const day of result.dates){const td=node('td'),entry=rows(day).find(item=>item.id===person.id);if(entry)td.append(cell(entry,day));row.append(td);}table.append(row);}
      const demand=node('tr');demand.append(node('th','Facility outstanding'));for(const day of result.dates){const td=node('td','Loading…');td.dataset.workloadDate=day.date;demand.append(td);}table.append(demand);host.append(table);
    }else{
      const month=node('div'),drill=node('div');month.className='availability-month';
      for(const day of result.dates){
        const control=button(day.date+' · '+total(allRows(day)),()=>{drill.replaceChildren(node('h4',day.date));for(const person of rows(day)){const row=node('p',person.name+' ');row.append(cell(person,day));drill.append(row);}},message);
        control.append(node('small','Scheduled '+total(allRows(day),'gross')+' · Vault '+total(allRows(day),'vaultHours')),node('small','Other unavailable '+total(allRows(day),'otherUnavailableHours')));
        const demand=node('small');demand.dataset.workloadDate=day.date;control.append(demand);month.append(control);
      }
      host.append(month,drill);
    }
    adminFetch('/admin/outstanding-production/workload'+range(result.dates[0].date,result.dates.at(-1).date))
      .then(response=>response.ok?response.json():Promise.reject(Error('Workload unavailable')))
      .then(data=>{for(const day of data.days){const cell=host.querySelector('[data-workload-date="'+day.date+'"]');if(cell)cell.textContent=fmt(day.required)+(day.unknown?' + unknown':'')+(day.capacity.shortage>0?' · Shortage '+fmt(day.capacity.shortage):'');}})
      .catch(()=>{for(const cell of host.querySelectorAll('[data-workload-date]'))cell.textContent='Workload unavailable';});
  }
  async function availability(date=staffDate||today(),selectedEmployee) {
    staffDate=date;
    const version=++staffVersion, panel=first('employeeAvailabilityPanel');
    const message=status(), toolbar=grid(), body=node('div');
    toolbar.classList.add('availability-toolbar');body.className='availability-workspace';
    panel.replaceChildren(node('h3','Employee Availability'),toolbar,message,body);
    const input=field(toolbar,'Availability week containing','date',null,date);
    input.onchange=()=>availability(input.value,selectedEmployee);
    const view=field(toolbar,'Availability view','select',[['weekly','Weekly'],['monthly','Monthly']],staffMode);
    view.onchange=()=>{staffMode=view.value;return availability(date,selectedEmployee);};
    toolbar.append(button('Today',()=>availability(today(),selectedEmployee),message));
    const period=direction=>staffMode==='weekly'?shift(date,direction*7):new Date(Date.UTC(Number(date.slice(0,4)),Number(date.slice(5,7))-1+direction,1)).toISOString().slice(0,10);
    toolbar.append(button(staffMode==='weekly'?'Previous Week':'Previous Month',()=>availability(period(-1),selectedEmployee),message),
      button(staffMode==='weekly'?'Next Week':'Next Month',()=>availability(period(1),selectedEmployee),message));
    const start=staffMode==='weekly'?sunday(date):date.slice(0,7)+'-01';
    const end=staffMode==='weekly'?shift(start,6):shift(new Date(Date.UTC(Number(date.slice(0,4)),Number(date.slice(5,7)),1)).toISOString().slice(0,10),-1);
    message.textContent='Loading availability…';
    try {
      const result=await api('/availability'+range(start,end));
      if(version!==staffVersion) return;
      message.textContent='';
      const active=result.people.filter(employee=>employee.active),hidden=hiddenEmployees();
      if(hidden.has(staffFilter))staffFilter='';
      const filter=field(toolbar,'Filter employees','select',[['','All visible employees'],...active.filter(row=>!hidden.has(String(row.id))).map(row=>[String(row.id),row.name])],staffFilter);
      filter.onchange=()=>{staffFilter=filter.value;return availability(date,selectedEmployee);};
      const manage=detail('Manage Visible Employees · '+active.filter(person=>hidden.has(String(person.id))).length+' hidden');
      manage.className='availability-visibility';manage.open=visibilityOpen;manage.addEventListener('toggle',()=>{visibilityOpen=manage.open;});
      const choices=grid();manage.append(choices,button('Show All Employees',()=>{saveHiddenEmployees(new Set());staffFilter='';return availability(date,selectedEmployee);},message));
      for(const person of active){const input=field(choices,person.name,'checkbox',null,!hidden.has(String(person.id)));
        input.onchange=()=>{if(input.checked)hidden.delete(String(person.id));else hidden.add(String(person.id));saveHiddenEmployees(hidden);visibilityOpen=true;return availability(date,selectedEmployee);};}
      body.append(manage);
      availabilityCalendar(body,result,date,selectedEmployee,message);
      facilityEditor(body,date,()=>availability(date,selectedEmployee));
      const form=detail('Configure Weekly Schedules and Date Exceptions'), selectors=grid(), editor=node('div'), preview=node('div');
      form.open=editorOpen||Boolean(selectedEmployee);form.addEventListener('toggle',()=>{editorOpen=form.open;});
      body.append(form);form.append(selectors,node('p',help),editor,preview);
      const employee=field(selectors,'Employee schedule','select',[['','Choose employee'],...active.map(row=>[row.id,row.name])],selectedEmployee);
      const kind=field(selectors,'Availability record','select',[['weekly','Weekly recurring schedule'],['absence','Employee absence'],['exception','Advanced single date exception']]);
      const effective=field(selectors,'Effective or exception date','date',null,date);
      const notes=field(selectors,'Administrator notes','text');
      const targets=detail('Choose employees for a bulk schedule');
      const checks=active.map(person=>[person.id,field(targets,person.name,'checkbox')]);
      form.append(targets);
      const copy=detail('Copy Schedule'), copyPreview=node('div');
      const source=field(copy,'Copy schedule from employee','select',[['','Choose source employee']]);
      copy.append(node('p','Copy into the current employee’s editable schedule for the selected effective date.'),
        copyPreview);
      selectors.after(copy);
      let getPayload, absenceFields, events=result.events, dateVersion=0, loadingDate=false;
      const selectedRecord=(records,person,recordKind,day)=>records.find(row=>
        row.employee_id===Number(person)&&row.kind===(recordKind==='weekly'?'weekly':'exception')&&
        (recordKind==='weekly'?row.effective_date<=day:row.effective_date===day));
      const selectedDestination=()=>selectedRecord(events,employee.value,kind.value,effective.value);
      function showEditor(payload, original) {
        editor.replaceChildren();preview.replaceChildren();
        if(kind.value==='weekly') {
          const fields=weekdays.map((name,index)=>{
            const row=detail(name);editor.append(row);return weeklyDay(row,payload?.[index],message);
          });
          getPayload=()=>fields.map(read=>read());
        } else if(kind.value==='absence') {
          const absent=field(editor,'Employee absent','checkbox',null,payload ? payload.employeeAbsent || payload.mode==='off' : true);
          const through=field(editor,'Through date (optional)','date',null,effective.value);
          const reason=field(editor,'Absence reason (optional)','text',null,payload?.absenceReason);
          absenceFields=()=>({employeeAbsent:absent.checked,through:through.value,absenceReason:reason.value});
        } else {
          const modes=[['adjust','Add shifts, commitments or absences'],['replace','Replace day shifts and commitments'],
            ['off','Full-day absence'],['inherit','Use recurring schedule']];
          const mode=field(editor,'Exception type','select',modes,payload?.mode || 'adjust');
          const read=intervals(editor,payload);
          const breaks=field(editor,'Total daily break','select',[
            ['0','No break'],...Array.from({length:24},(_,i)=>[String((i+1)*10),((i+1)*10)+' minutes']),
            ['timed','Use exact break times']
          ],payload?.breakMinutes || (payload?.breaks?.length?'timed':'0'));
          const readVault=vaultFields(editor,payload||{},true);
          getPayload=()=>{
            const values=read();
            if(breaks.value!=='timed')values.breaks=[];
            const {vault,...rest}=original||{};
            return {...rest,...values,...readVault(),breakMinutes:breaks.value==='timed'?undefined:Number(breaks.value),mode:mode.value};
          };
        }
        targets.hidden=kind.value!=='weekly';
        notes.parentElement.hidden=kind.value==='absence';
      }
      function draw() {
        copyPreview.replaceChildren();
        const selected=selectedDestination();
        notes.value=selected?.notes || '';
        source.replaceChildren(new Option('Choose source employee',''),...active
          .filter(person=>String(person.id)!==employee.value).map(person=>new Option(person.name,person.id)));
        copy.hidden=!employee.value||kind.value==='absence';
        showEditor(selected?.payload,selected?.payload);
      }
      function describeDay(day) {
        const lines=Object.entries(groups).flatMap(([key,title])=>day?.[key]?.length?
          [title+': '+day[key].map(interval=>interval.start+'–'+interval.end).join(', ')]:[]);
        if(day?.breakMinutes!=null)lines.push('Total break: '+day.breakMinutes+' min');
        if(day?.vault)lines.push('Vault: '+(day.vault.mode==='custom'?fmt(day.vault.hours):day.vault.mode==='all'?'Full shift':'Half shift'));
        return lines.join(' · ')||'Scheduled day off';
      }
      source.onchange=()=>copyPreview.replaceChildren();
      copy.append(button('Preview Copy Schedule',async()=>{
        copyPreview.replaceChildren();
        if(loadingDate)throw new Error('Wait for the selected date to load.');
        const sourceId=source.value,destinationId=employee.value,recordKind=kind.value,day=effective.value;
        if(!sourceId||sourceId===destinationId||!destinationId||recordKind==='absence')throw new Error('Choose a different source employee and a destination schedule.');
        const latest=await api('/availability'+range(day,day));
        if(version!==staffVersion||source.value!==sourceId||employee.value!==destinationId||kind.value!==recordKind||effective.value!==day)return;
        const record=selectedRecord(latest.events,sourceId,recordKind,day);
        if(!record||!latest.people.some(person=>person.active&&String(person.id)===sourceId))throw new Error('The source has no saved schedule for this date and record type.');
        const destination=active.find(person=>String(person.id)===destinationId);
        const from=active.find(person=>String(person.id)===sourceId);
        const copyDay=value=>Object.fromEntries([...Object.keys(groups),'breakMinutes','vault'].filter(key=>Object.hasOwn(value,key)).map(key=>[key,structuredClone(value[key])]));
        const copied=recordKind==='weekly'?record.payload.map(copyDay):{...copyDay(record.payload),mode:record.payload.mode};
        copyPreview.replaceChildren(node('p','Copy '+from.name+' → '+destination.name+' · Source effective '+record.effective_date+' · Destination effective '+day+
          (recordKind==='weekly'?' · Recurring weekly pattern':' · Single date only')),
          list(recordKind==='weekly'?copied.map((value,index)=>weekdays[index]+': '+describeDay(value)):
            [copied.mode+' · '+describeDay(copied)]),
          node('p','This replaces the destination draft, including Vault designations. Save it through the availability review. Source records and the destination’s attendance and driving assignments stay intact.'));
        const confirm=field(copyPreview,'Confirm replacement of destination draft','checkbox');
        copyPreview.append(button('Use Copied Schedule',()=>{
          if(!confirm.checked)throw new Error('Confirm replacing the destination draft.');
          const original=recordKind==='exception'?getPayload():selectedDestination()?.payload;
          showEditor(copied,original);
          checks.forEach(([,input])=>{input.checked=false;});
          copyPreview.replaceChildren(node('p','Copied to draft. Review or adjust the fields, then use Preview Availability Change.'));
        },message),button('Cancel Copy',()=>copyPreview.replaceChildren(),message));
      },message));
      employee.onchange=kind.onchange=()=>{if(!loadingDate)draw();};
      effective.onchange=async()=>{
        const request=++dateVersion,day=effective.value;
        loadingDate=true;copyPreview.replaceChildren();preview.replaceChildren();
        try{
          if(!day)throw new Error('Choose an effective date.');
          const response=await api('/availability'+range(day,day));
          if(request!==dateVersion||version!==staffVersion)return;
          events=response.events;
          draw();
        }catch(error){if(request===dateVersion)message.textContent=error.message;}
        finally{if(request===dateVersion)loadingDate=false;}
      };
      draw();
      function readDraft() {
        const bulk=checks.filter(([,input])=>input.checked).map(([employee])=>employee);
        const employeeIds=kind.value==='weekly' && bulk.length ? bulk : [Number(employee.value)];
        return {employeeIds,kind:kind.value,date:effective.value,
          ...(kind.value==='absence'?absenceFields():{notes:notes.value,payload:getPayload()})};
      }
      form.append(button('Preview Availability Change',async()=>{
        if(loadingDate)throw new Error('Wait for the selected date to load.');
        const payload=readDraft();
        const plan=await api('/availability/preview',payload);
        preview.replaceChildren(list(plan.preview.map(person=>person.name+' · '+fmt(person.total)+': '+person.days.map(row=>
          row.date+' '+fmt(row.net)+(row.warnings.length?' '+row.warnings.join(' '):'')).join(' | '))));
        const reviewed=field(preview,'Confirm these employee availability changes','checkbox');
        preview.append(button('Save Reviewed Availability',async()=>{
          if(!reviewed.checked) throw new Error('Confirm the preview first.');
          if(JSON.stringify(readDraft())!==JSON.stringify(payload))throw new Error('Availability draft changed. Preview the current changes before saving.');
          await write('/availability',{...payload,token:plan.token,confirmed:true});
          await availability(effective.value,employee.value);
        },message));
      },message));
    }catch(error){if(version===staffVersion) message.textContent=error.message;}
  }

  function balance(row) {
    if(row.capacity.shortage>0) return (row.capacity.complete?'Shortage · ':'Minimum known shortage · ')+fmt(row.capacity.shortage);
    if(row.capacity.complete) return 'Unused capacity · '+fmt(row.capacity.unused);
    return 'Provisional · Capacity or demand unresolved';
  }
  function openCook(cook) {
    adminCalendarStartDate=startOfWeek(new Date(cook.date+'T12:00:00'));
    showAdminTab('calendar');
    return adminFetch('/schedule'+range(cook.date,cook.date)).then(async response=>{
      if(!response.ok) throw new Error('Could not reopen the production card.');
      const rows=await response.json();
      if(!openCalendarBatchById(cook.date,parseSchedulePayload(rows[0]?.tasks||''),cook.id))throw Error('The scheduled batch could not be located.');
    });
  }
  function comparison(result,parent,message,allocationEditor) {
    parent.replaceChildren();
    const headline=grid(); parent.append(headline);
    headline.append(node('p',(result.hypothetical?'Hypothetical · ':'')+'Known capacity in this view · '+fmt(result.weekly.available)),
      node('p','Scheduled employee hours · '+fmt(result.weekly.gross)),node('p','Vault hours · '+fmt(result.weekly.vault)),node('p','Other unavailable hours · '+fmt(result.weekly.otherUnavailable)),
      node('p','Known scheduled demand · '+fmt(result.weekly.scheduled)),node('p','Production '+fmt(result.weekly.scheduledProduction)+' · Facility tasks '+fmt(result.weekly.scheduledFacility)),node('p','Net balance in this view · '+fmt(result.weekly.balance)),
      node('p','Unallocated cook forecast labor · '+fmt(result.weekly.unallocated)));
    for(const row of result.days) {
      const details=detail(row.date+' · '+fmt(row.available)+' available / '+fmt(row.scheduled)+' scheduled · '+balance(row));
      details.className='capacity-day';
      const scale=Math.max(row.available||0,row.scheduled,1);
      for(const [label,value] of [['Known availability',row.available],['Known scheduled',row.scheduled]]) {
        if(value==null) continue;
        const meter=node('meter');meter.max=scale;meter.value=value;meter.setAttribute('aria-label',label);
        details.append(node('span',label+' '+fmt(value)),meter);
      }
      details.append(list([
        'Scheduled employees · '+row.employeeCount+' | Unconfigured employees · '+row.unconfigured,
        'Scheduled '+fmt(row.gross)+' · Vault '+fmt(row.vault)+' · Other unavailable '+fmt(row.otherUnavailable)+' · Net production '+fmt(row.available),
        'Breaks '+fmt(row.breaks)+' · Commitments '+fmt(row.commitments)+' · Absences '+fmt(row.absences)+' · Driving '+fmt(row.driving),
        'Production '+fmt(row.scheduledProduction)+' · Facility tasks '+fmt(row.scheduledFacility),
        'Forecast allocated '+fmt(row.scheduledForecast)+' · Other planned '+fmt(row.scheduledLegacy-row.scheduledFacility),
        'Assigned '+fmt(row.assigned)+' · Open '+fmt(row.unassigned),
        'Labor generated by cooks '+fmt(row.generated)+' · Unallocated '+fmt(row.unallocated),
        ...Object.entries(row.phases).map(([phase,value])=>phase+' scheduled · '+fmt(value)+(row.demandComplete?'':' known')),
        ...Object.entries(row.processHours||{}).map(([key,value])=>(window.ProductionCalendarConfig?.batchChecklistItems?.find(row=>row.key===key)?.label||key)+' · '+fmt(value)+' scheduled process labor'),
        ...(row.scenarioChange ? ['Hypothetical total-only labor adjustment · '+fmt(row.scenarioChange)] : []),
        ...row.warnings
      ]));
      const employeeDetails=detail('Employee assignments and availability');
      for(const person of row.workers) {
        const entry=node('div');
        entry.append(node('p',availabilityRow(person)+' · Gross '+fmt(person.gross)+' · Breaks '+fmt(person.breaks)+
          ' · Vault '+fmt(person.vaultHours)+' · Non-production '+fmt(person.commitments)+' · Assigned '+fmt(person.assigned)+' · Remaining '+fmt(person.remaining)+
          (person.overAllocated?' · Over-allocated by total hours':'')));
        if(person.id) entry.append(button('Review '+person.name+' schedule',()=>{showAdminTab('employeeAvailability',{date:row.date,employeeId:person.id});},message));
        employeeDetails.append(entry);
      }
      details.append(employeeDetails);
      const allocationDetails=detail('Scheduled work and reconciliation');
      for(const item of row.legacy) allocationDetails.append(node('p',item.name+' · '+(item.facility?'Facility task ':item.adaptive?'Standard planning estimate ':item.processKey?'Standard process ':'Legacy ')+fmt(item.hours)+
        (item.facility&&item.actualHours!=null?' · Actual '+fmt(item.actualHours):'')+(item.taskId?' · Task ID '+item.taskId:'')+(item.unresolved?' · Allocation unresolved':'')));
      for(const item of row.allocations) {
        allocationDetails.append(node('p','Forecast allocation · '+fmt(item.minutes/60)+' · '+(item.employee_id?'Employee ID '+item.employee_id:'Open')+
          ' · '+item.notes));
        if(allocationEditor) allocationDetails.append(button('Edit Forecast Allocation',()=>allocationEditor(item,row.date),message));
      }
      details.append(allocationDetails);
      for(const cook of row.cooks){if(cook.rateSources?.length)details.append(node('p',cook.name+' · '+cook.rateSources.join(' · ')));details.append(button('Open '+cook.name+' production card',()=>openCook(cook),message));window.LaborCalculationHistory?.link(details,{itemId:cook.itemId,product:cook.name,batchId:cook.id});}
      if(!result.hypothetical) details.append(button('Review availability for '+row.date,()=>showAdminTab('employeeAvailability',{date:row.date}),message));
      parent.append(details);
    }
  }

  function renderRoster(day, parent, feedback) {
    const roster=detail('Daily Labor Roster · '+day.date);
    roster.id='dailyLaborRoster';
    const totals=grid();
    for(const [label,value] of [
      ['Scheduled employee hours',day.gross],['Scheduled working time after breaks',day.scheduledWorking],['Absence deductions',day.absences],
      ['Driving deductions',day.driving],['Vault hours',day.vault],['Other non-production deductions',day.commitments],
      ['Total other unavailable hours',day.otherUnavailable],
      ['Available labor',day.available],['Required production labor',day.scheduledProduction],['Required facility task labor',day.scheduledFacility],['Total scheduled labor',day.scheduled]
    ]) totals.append(node('p',label+' · '+fmt(value)));
    roster.append(totals,node('p',balance(day)));
    for(const employee of day.workers) {
      const row=detail(availabilityRow(employee));
      const schedule=(employee.shifts || []).map(span=>{
        const format=value=>timeLabel(asTime(asMinutes(value)%1440))+(asMinutes(value)>=1440?' next day':'');
        return span.anchor+' · '+format(span.start)+'–'+format(span.end);
      });
      row.append(node('p',schedule.join(' / ') || (employee.configured?'Scheduled day off':'Schedule unconfigured')),
        node('p','Break '+fmt(employee.scheduledBreaks)+' · Working '+fmt(employee.scheduledWorking)+
          ' · Available '+fmt(employee.net)));
      const controls=grid();
      const status=field(controls,'Daily status','select',[['working','Working'],['absent','Absent'],['driving','Driving']],
        employee.employeeAbsent?'absent':employee.driving?'driving':'working');
      const reason=field(controls,'Absence reason (optional)','text',null,employee.absenceReason);
      const duration=field(controls,'Driving duration','select',[['all','All Day'],['half','½ Day'],['custom','Custom']],employee.driving?.mode);
      const hours=field(controls,'Driving hours','number',null,employee.driving?.hours);
      const readVault=vaultFields(controls,Object.hasOwn(employee,'vaultOverride')?{vault:employee.vaultOverride}:{},true);
      hours.min='0.25';hours.max=String(employee.scheduledWorking??24);hours.step='0.25';
      function fields() {
        reason.parentElement.hidden=status.value!=='absent';
        duration.parentElement.hidden=status.value!=='driving';
        hours.parentElement.hidden=status.value!=='driving'||duration.value!=='custom';
      }
      status.onchange=duration.onchange=fields;fields();
      const saved=button('Save daily status',async()=>{
        const payload={employeeIds:[employee.id],kind:'staffing',date:day.date,status:status.value,
          ...readVault(),vaultInherit:!Object.hasOwn(readVault(),'vault'),
          ...(status.value==='absent'?{absenceReason:reason.value}:{}),
          ...(status.value==='driving'?{driving:{mode:duration.value,...(duration.value==='custom'?{hours:hours.valueAsNumber}:{})}}:{})};
        const plan=await api('/availability/preview',payload);
        await write('/availability',{...payload,token:plan.token,confirmed:true});
        await open(day.date,true);
        first('productionCapacityPanel').querySelector('[data-roster-confirmation]').textContent='Daily status saved for '+employee.name+'.';
      },feedback);
      row.append(controls,saved);roster.append(row);
    }
    parent.append(roster);
    return roster;
  }

  let capacityDate, mode='weekly', capacityVersion=0, calendarData,customThrough;
  async function open(date=capacityDate||today(),showRoster=false) {
    capacityDate=date;
    const version=++capacityVersion;
    const panel=first('productionCapacityPanel'), toolbar=grid(), message=status(), output=node('div');
    panel.replaceChildren(node('h3','Production Capacity'), toolbar,message,output);
    const input=field(toolbar,'Capacity date','date',null,date);
    toolbar.append(button('Return to production planning',()=>window.ProductionPlanning.open(date),message));
    toolbar.append(button('Today',()=>open(today(),showRoster),message));
    input.onchange=()=>open(input.value,showRoster);
    const view=field(toolbar,'Capacity view','select',[['weekly','Weekly'],['daily','Daily'],['monthly','Monthly'],['custom','Custom range']],mode);
    view.onchange=()=>{mode=view.value;open(input.value);};
    const monthStart=date.slice(0,7)+'-01';
    const monthNext=new Date(Date.UTC(Number(date.slice(0,4)),Number(date.slice(5,7)),1)).toISOString().slice(0,10);
    const from=mode==='daily'||mode==='custom'?date:mode==='monthly'?monthStart:sunday(date);
    const through=mode==='custom'?field(toolbar,'Capacity through','date',null,customThrough&&customThrough>=date?customThrough:shift(date,6)):null;
    if(through)through.onchange=()=>{customThrough=through.value;return open(date,showRoster);};
    const to=mode==='custom'?through.value:mode==='daily'?date:mode==='monthly'?shift(monthNext,-1):shift(from,6);
    const period=direction=>mode==='monthly'?new Date(Date.UTC(Number(date.slice(0,4)),Number(date.slice(5,7))-1+direction,1)).toISOString().slice(0,10):shift(date,direction*(mode==='daily'?1:mode==='custom'?Math.max(1,(Date.parse(to)-Date.parse(from))/86400000+1):7));
    function navigate(direction){const next=period(direction);if(mode==='custom')customThrough=shift(next,(Date.parse(to)-Date.parse(from))/86400000);return open(next);}
    toolbar.append(button('Previous Period',()=>navigate(-1),message),button('Next Period',()=>navigate(1),message));
    message.textContent='Loading scheduled labor and employee availability…';
    try {
      const result=await api('/dashboard'+range(from,to));
      if(version!==capacityVersion) return;
      message.textContent='';
      const rosterMessage=status();rosterMessage.dataset.rosterConfirmation='';
      panel.insertBefore(rosterMessage,output);
      const rosterHost=node('div');panel.insertBefore(rosterHost,output);
      const rosterDay=result.days.find(day=>day.date===date);
      if(rosterDay)renderRoster(rosterDay,rosterHost,rosterMessage).open=showRoster;
      facilityEditor(rosterHost,date,()=>open(date,showRoster));
      const outstanding=node('div');
      panel.insertBefore(outstanding,output);
      globalThis.OutstandingProduction?.workloadVisualization(outstanding,from,to);
      const summaryHost=node('div');outstanding.append(summaryHost);globalThis.OutstandingProduction?.capacitySummary(summaryHost,from,to);
      const allocations=detail('Allocate Forecast Labor to a Work Date'), allocationBody=node('div');
      const scenario=detail('Hypothetical Capacity Planning'), scenarioBody=node('div');
      panel.append(allocations,scenario);
      allocations.append(allocationBody);scenario.append(scenarioBody);
      let catalogPromise;
      const getCatalog=()=>catalogPromise || (catalogPromise=Promise.all([api('/forecasts'),api('/availability'+range(date,date))])
        .catch(error=>{catalogPromise=null;throw error;}));
      async function allocationForm(existing,workDate=date) {
        allocations.open=true;
        const [cooks,staff]=await getCatalog();
        if(version!==capacityVersion) return;
        const form=grid();
        allocationBody.replaceChildren(form);
        const cook=field(form,'Production batch forecast','select',[['','Choose a current saved forecast'],
          ...cooks.filter(row=>row.snapshotId && !row.stale).map(row=>[row.id,row.date+' · '+row.name+' · '+row.id.slice(0,8)])],existing?.batch_id);
        const work=field(form,'Work date','date',null,workDate);
        const requirement=field(form,'Forecast requirement','select',[['','Choose requirement']]);
        const employee=field(form,'Assigned employee','select',[['','Open labor'],...staff.people.filter(row=>row.active)
          .map(row=>[row.id,row.name])],existing?.employee_id);
        const amount=field(form,'Allocated person-hours','number',null,existing ? existing.minutes/60 : '');
        const legacy=field(form,'Reviewed legacy task ID to replace (optional)','text',null,existing?.legacy_task_id);
        const notes=field(form,'Allocation notes','text',null,existing?.notes);
        const override=field(form,'Reviewed prerequisite override (if needed)','text');
        const allocationMessage=status();
        function options() {
          const batch=cooks.find(row=>row.id===cook.value);
          requirement.replaceChildren(new Option('Choose requirement',''),...(batch?.estimate?.rows || []).map(row=>new Option(
            row.name+' · '+row.phase+' · Approved '+fmt(row.laborSeconds==null?null:row.laborSeconds/3600),row.id)));
          requirement.value=existing?.requirement_id || '';
          if(!requirement.value) requirement.value='';
        }
        cook.onchange=options;options();
        allocationBody.append(node('p','Assign only the work intended for this date. A reviewed legacy replacement uses the permanent task ID and must have the same hours.'),
          button(existing?'Save Allocation Revision':'Save Forecast Allocation',async()=>{
            const batch=cooks.find(row=>row.id===cook.value);
            if(!batch) throw new Error('Choose a current saved forecast.');
            const result=await write('/allocations',{allocationId:existing?.allocation_id,revision:existing?.revision,
              batchId:batch.id,snapshotId:batch.snapshotId,requirementId:requirement.value,
              workDate:work.value,hours:amount.valueAsNumber,employeeId:Number(employee.value)||null,legacyTaskId:legacy.value.trim()||null,notes:notes.value,override:override.value});
            if(result.id) {calendarData=null;await open(work.value);}
          },allocationMessage),allocationMessage);
        if(existing) allocationBody.append(button('Cancel This Allocation',async()=>{
          if (!window.confirm('Cancel this allocation and preserve its history?')) return;
          await write('/allocations',{allocationId:existing.allocation_id,revision:existing.revision,cancelled:true,notes:notes.value});
          calendarData=null;await open(workDate);
        },allocationMessage),button('View Revision History',async()=>{
          const history=await api('/allocations/'+existing.allocation_id+'/history');
          allocationBody.append(list(history.map(row=>'Revision '+row.revision+' · '+row.work_date+' · '+fmt(row.minutes/60)+
            (row.cancelled?' · Cancelled':'')+' · '+row.recorded_at+' · '+row.notes)));
        },allocationMessage));
      }
      allocations.addEventListener('toggle',async()=>{
        if(allocations.open && !allocationBody.children.length) {
          try { await allocationForm(null,date); } catch(error){message.textContent=error.message;}
        }
      });
      scenario.addEventListener('toggle',async()=>{
        if(!scenario.open || scenarioBody.children.length) return;
        try {
          const [staffResponse,profiles]=await Promise.all([api('/availability'+range(date,date)),adminFetch('/admin/production-requirements')]);
          if(!profiles.ok) throw new Error('Could not load published profile choices.');
          const items=(await profiles.json()).items.filter(item=>item.profile?.status==='published');
          const inputs=grid();
          const work=field(inputs,'Scenario work date','date',null,date);
          const staffing=field(inputs,'Staffing change','select',[['','No staffing change'],['add','Add a hypothetical employee'],
            ['adjust','Add a non-production commitment to an existing schedule'],
            ['replace','Change an existing employee shift'],['remove','Remove employee from pool']]);
          const person=field(inputs,'Employee for shift change','select',[['','Select employee'],...staffResponse.people.filter(row=>row.active)
            .map(row=>[row.id,row.name])]);
          const planned=field(inputs,'Change in scheduled labor hours','number',null,0);
          const product=field(inputs,'Hypothetical cook product','select',[['','No hypothetical cook'],...items.map(row=>[row.id,row.name])]);
          const versionSelector=field(inputs,'Hypothetical published profile','select',[['','Choose a published profile']]);
          const quantity=field(inputs,'Hypothetical cook quantity','number');
          const scheduled=field(inputs,'Hypothetical cook hours explicitly allocated on scenario date','number',null,0);
          const requirements=node('div'), downstreamBlock=node('div');
          let choices=[], counts=[], downstream=[], forecastRows=[];
          product.onchange=async()=>{
            try {
              const selected=product.value;
              versionSelector.replaceChildren(new Option('Choose a published profile',''));
              choices=[];counts=[];downstream=[];forecastRows=[];requirements.replaceChildren();downstreamBlock.replaceChildren();
              if(!selected) return;
              const response=await adminFetch('/admin/production-requirements/items/'+selected+'/versions');
              if(!response.ok) throw new Error('Could not load versions.');
              for(const row of (await response.json()).filter(row=>row.status==='published' && !row.archived)) {
                if(product.value!==selected) return;
                versionSelector.add(new Option('Version '+row.version+' · '+row.effective_date,row.id));
              }
            } catch(error){message.textContent=error.message;}
          };
          versionSelector.onchange=async()=>{
            try {
              const selected=versionSelector.value;
              choices=[];counts=[];downstream=[];forecastRows=[];requirements.replaceChildren();downstreamBlock.replaceChildren();
              if(!selected) return;
              const response=await adminFetch('/admin/production-requirements/versions/'+selected);
              if(!response.ok) throw new Error('Could not load requirements.');
              const model=await response.json();
              if(versionSelector.value!==selected) return;
              forecastRows=model.requirements.filter(row=>row.disposition==='included');
              quantity.value=model.config.batchQuantity??'';
              requirements.append(node('p','Scheduled basis · '+model.config.batchBasis.unit));
              for(const row of model.requirements.filter(row=>row.disposition==='included')) {
                if(row.designation!=='required') choices.push([row.id,field(requirements,row.name,'select',
                  [['','Undecided'],['include','Include'],['skip','Exclude']])]);
                if(row.labor.method==='fixed-occurrence') counts.push([row.id,field(requirements,'Occurrences · '+row.name,'number')]);
              }
            } catch(error){message.textContent=error.message;}
          };
          scenarioBody.append(inputs,requirements,downstreamBlock,button('Add Hypothetical Downstream Allocation',()=>{
            if(!forecastRows.length) throw new Error('Choose a published forecast profile first.');
            const row=grid();
            const requirement=field(row,'Hypothetical downstream requirement','select',[['','Choose requirement'],...forecastRows.map(row=>[row.id,row.name])]);
            const date=field(row,'Hypothetical downstream work date','date');
            const hours=field(row,'Hypothetical downstream person-hours','number');
            downstream.push({requirement,date,hours});downstreamBlock.append(row);
            row.append(button('Remove Hypothetical Allocation',()=>{
              downstream=downstream.filter(entry=>entry.requirement!==requirement);row.remove();
            },message));
          },message),node('p',help));
          const read=intervals(scenarioBody);
          scenarioBody.append(button('Compare Hypothetical Capacity',async()=>{
            const cook=versionSelector.value?{versionId:versionSelector.value,batchQuantity:quantity.valueAsNumber,
              apply:choices.filter(([,input])=>input.value==='include').map(([id])=>id),
              skip:choices.filter(([,input])=>input.value==='skip').map(([id])=>id),
              occurrences:Object.fromEntries(counts.filter(([,input])=>input.value!=='').map(([id,input])=>[id,input.valueAsNumber]))}:null;
            const next=await api('/preview',{from,to,scenario:{date:work.value,employeeId:Number(person.value)||null,staffMode:staffing.value,
              intervals:read(),plannedChange:planned.valueAsNumber,scheduledCookHours:scheduled.valueAsNumber,cook,
              downstream:downstream.map(row=>({requirementId:row.requirement.value,date:row.date.value,hours:row.hours.valueAsNumber}))}});
            if(version===capacityVersion) comparison(next,output,message);
          },message),button('Discard Scenario',()=>open(date),message));
        }catch(error){message.textContent=error.message;}
      });
      comparison(result,output,message,allocationForm);
      globalThis.ProductionProgress?.planning(output,from,to);
    }catch(error){if(version===capacityVersion)message.textContent=error.message;}
  }

  function calendar(container,from,sequence) {
    const key=from+':'+sequence;
    if(calendarData?.key!==key) calendarData={key,promise:Promise.all([api('/calendar'+range(from,shift(from,41))),adminFetch('/admin/outstanding-production/workload'+range(from,shift(from,41))).then(response=>response.ok?response.json():null).catch(()=>null)]).then(([calendar,workload])=>({calendar,workload}))};
    const entry=calendarData;
    entry.promise.then(({calendar,workload})=>{
      if(calendarData!==entry) return;
      for(const row of calendar.days) {
        const cell=container.querySelector('[data-schedule-date="'+row.date+'"] [data-capacity-calendar]');
        if(!cell) continue;
        cell.replaceChildren(node('div',fmt(row.scheduled)+' scheduled / '+fmt(row.available)+' available'),
          node('div',balance(row)));
        const remaining=workload?.days.find(day=>day.date===row.date);
        if(remaining)cell.append(node('div',fmt(remaining.required)+' known outstanding'+(remaining.unknown?' · '+remaining.unknown+' unknown':'')));
        if(row.facility)cell.append(node('strong',facilityLabel(row.facility)),...row.warnings.filter(text=>text.includes('facility')).map(text=>node('div',text)));
      }
    }).catch(()=>{
      if(calendarData!==entry) return;
      for(const cell of container.querySelectorAll('[data-capacity-calendar]')) cell.textContent='Scheduled capacity unavailable.';
    });
  }
  return {availability,open,calendar};
})();
