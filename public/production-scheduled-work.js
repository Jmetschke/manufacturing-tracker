window.ScheduledProductionWork=(()=>{
  const node=(tag,text)=>{const el=document.createElement(tag);if(text!=null)el.textContent=text;return el;};
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  function attach(container,employee,target) {
    const box=node('details');
    box.className='production-scheduled-work';
    box.append(node('summary','Scheduled Manufacturing Work'));
    const label=node('label','Work date '),date=node('input'),results=node('div');
    date.type='date';date.value=today();label.append(date);box.append(label,results);container.append(box);
    let sequence=0;
    async function load() {
      if(!box.open)return;
      const version=++sequence;
      results.textContent='Loading scheduled work…';
      try {
        const query=new URLSearchParams({date:date.value});
        if(employee?.value)query.set('employee',employee.value);
        const response=await fetch('/production-scheduled-work?'+query,{cache:'no-store'});
        if(!response.ok)throw new Error('Scheduled work is unavailable.');
        const rows=await response.json();
        if(version!==sequence)return;
        results.replaceChildren();
        for(const row of rows) {
          const line=node('div');
          line.append(node('p',row.product+' · '+row.requirement+' · '+(row.employee||'Open labor')+
            ' · Cook '+(row.cookDate||'schedule pending')+' · '+row.status.replaceAll('_',' ')));
          if(row.planning) {
            const info=row.planning, fmt=window.ProductionProgress;
            line.append(node('p',(info.pending?'Schedule pending review · ':'')+'Original cook '+info.originalCookDate+
              ' · Finalized batch labor '+fmt.hours(info.finalizedSeconds)+' · Expected '+fmt.pct(info.expectedFraction)+
              ' · Requirement remaining '+fmt.hours(info.remainingSeconds)+(row.overdue?' · Overdue':'')+(info.warning?' · '+info.warning:'')));
          }
          if(target && row.itemId && row.cookDate && !['closed','completed','not_applicable'].includes(row.status)) {
            const choose=node('button','Select Original Batch');choose.type='button';
            choose.onclick=()=>{
              if(![...target.options].some(option=>option.value===row.batchId)) {
                const option=new Option(row.product+' · '+row.cookDate,row.batchId);
                option.dataset.item=row.itemId;option.dataset.batch=row.batchId;target.add(option);
              }
              target.value=row.batchId;
              target.dispatchEvent(new Event('change'));
            };
            line.append(choose);
          }
          results.append(line);
        }
        if(!rows.length)results.textContent='No assigned or open work on this date.';
      }catch(error){if(version===sequence)results.textContent=error.message;}
    }
    box.addEventListener('toggle',load);
    date.addEventListener('change',load);
    employee?.addEventListener('change',load);
  }
  return {attach};
})();
