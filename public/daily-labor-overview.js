window.DailyLaborOverview=(()=>{
  const panel=document.getElementById('dailyLaborOverviewTab');
  const element=(tag,text)=>{
    const node=document.createElement(tag);
    if(text!=null) node.textContent=text;
    return node;
  };
  const title=element('h2','Daily Labor Overview'), date=element('p'), status=element('p');
  status.setAttribute('role','status');
  const details=element('div'), refresh=element('button','Refresh');
  refresh.type='button';
  refresh.onclick=load;
  panel.append(title,date,refresh,status,details);
  const hours=value=>value==null?'Unavailable':value.toLocaleString(undefined,{maximumFractionDigits:2})+' h';
  const progress=value=>value?value.count+' of '+value.total+' requirements confirmed':'Confirmed progress unavailable';
  function render(model) {
    date.textContent=model.date;
    details.replaceChildren();
    if(model.facility){const value=model.facility;details.append(element('p',value.mode==='closed'?'Facility closed':value.mode==='half'?'Facility half day · individual hours':'Facility hours · '+value.start+'–'+value.end));
      for(const warning of model.facilityWarnings||[])details.append(element('p',warning));}
    const comparison=element('section');
    const summary=element('dl');
    const figures=[
      [model.demandComplete?'Man-hours needed':'Known man-hours needed (partial forecast)',model.neededHours],
      [model.availabilityComplete?'Man-hours scheduled':'Known man-hours scheduled',model.scheduledHours],
      ['Absence deductions',model.absenceHours],['Driving deductions',model.drivingHours],['Break deductions',model.breakHours],
      ['Vault hours',model.vaultHours],
      ['Other non-production deductions',model.commitmentHours],
      ['Total other unavailable hours',model.otherUnavailableHours],
      [model.availabilityComplete?'Available man-hours':'Known available man-hours',model.availableHours]
    ];
    for(const [label,value] of figures) summary.append(element('dt',label),element('dd',hours(value)));
    const {complete,shortage,unused}=model.comparison;
    const balance=!complete ? 'Incomplete information. A full capacity comparison is unavailable.' :
      shortage>1e-9 ? 'Labor shortage of '+hours(shortage) :
      unused>1e-9 ? 'Additional available labor of '+hours(unused) : 'Scheduled labor covers today’s needs.';
    comparison.append(element('h3','Labor and capacity'),summary,element('p',balance));
    const max=Math.max(model.neededHours||0,model.availableHours||0,1);
    for(const [label,value] of [['Known demand',model.neededHours],['Known capacity',model.availableHours]]) if(value!=null) {
      const name=element('p',label+' · '+hours(value));
      const meter=element('meter');meter.max=max;meter.value=value;meter.setAttribute('aria-label',label);
      comparison.append(name,meter);
    }
    const workload=element('section');
    workload.append(element('h3','Work allocated today'));
    if(!model.work.length) workload.append(element('p','No dated labor allocations.'));
    for(const work of model.work) {
      const row=element('article');
      row.append(element('h4',work.product+(work.batchNumber?' · Batch '+work.batchNumber:'')),
        element('p',[work.cookDate,work.quantity!=null?work.quantity+' scheduled units':'',work.phase,work.work,hours(work.hours)]
          .filter(Boolean).join(' · ')));
      if(work.confirmed)row.append(element('p',progress(work.confirmed)));
      if(work.incomplete)row.append(element('p','Forecast information requires review.'));
      workload.append(row);
    }
    const cooks=element('section');
    cooks.append(element('h3','Today’s scheduled cooks'),element('p',model.scheduledCookCount+' cooks'));
    for(const cook of model.cooks) {
      cooks.append(element('p',[cook.product,cook.batchNumber?'Batch '+cook.batchNumber:'',cook.quantity,
        'Forecast '+cook.forecast,progress(cook.confirmed),cook.hasAllocatedWork?'':'No dated allocation shown']
        .filter(Boolean).join(' · ')));
    }
    const recorded=element('section');
    recorded.append(element('h3','Today’s production progress'),
      element('p','Finalized man-hours recorded · '+hours(model.actualFinalizedHours)),
      element('p','Estimated labor remaining for today’s allocations · '+hours(model.remainingHours)),
      element('p','Remaining available shift time · Unavailable. Daily totals do not establish remaining shift time.'));
    if(model.outstanding)recorded.append(element('p','Known outstanding labor scheduled today · '+hours(model.outstanding.required)+' · '+model.outstanding.unknown+' unknown requirements'));
    if(model.remainingHours==null)recorded.append(element('p','Some work spans other dates or needs forecast and progress review.'));
    details.append(comparison,workload,cooks,recorded);
  }
  let active=false, busy=false;
  async function load() {
    if(!active||busy||document.hidden)return;
    busy=true;refresh.disabled=true;
    try {
      const response=await fetch('/daily-labor-overview',{cache:'no-store'});
      if(!response.ok) throw Error('Daily labor overview is temporarily unavailable.');
      render(await response.json());
      status.textContent='';
    } catch(error) {status.textContent=error.message;}
    finally {busy=false;refresh.disabled=false;}
  }
  window.setInterval(load,30000);
  document.addEventListener('visibilitychange',load);
  return {open(value){active=value;if(active)load();}};
})();
