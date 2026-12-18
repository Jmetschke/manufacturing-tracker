const terminal=new Set(['completed','closed','cancelled','not_applicable']);

function started(batch,progress) {
  const calendarWork=['cooking','postCookingProcessing','packaging','sealed','counted']
    .some(key=>batch.checklist?.steps[key]===true);
  return Boolean(calendarWork||batch.review?.status==='in_progress'||batch.requirements.some(row=>row.completion?.status==='completed'||row.progress>0||row.status==='in_progress')||
    progress?.expected.actualSeconds>0||progress?.expected.provisionalSeconds>0||
    progress?.evidence.open>0||progress?.evidence.pending>0||progress?.evidence.output?.some(row=>
      row.accepted>0||row.rejected>0));
}

function outstanding(row) {
  return !terminal.has(row.status)||row.review?.reworkSeconds>0;
}

module.exports={started,outstanding};

const exceptionLabels={
  overdue:'Overdue production',behind:'Behind expected progress',unscheduled:'Outstanding work needing scheduling',
  on_track:'Active production on track',unknown:'Production requiring further information',other:'Future and historical production'
};

function assess(batch,progress,today) {
  const active=started(batch,progress);
  const pending=progress?.schedule.pending||batch.duplicate||batch.missingCalendar;
  const open=batch.requirements.filter(row=>outstanding(row)&&(row.designation==='required'||row.measurementScope||row.allocations.length));
  const steps=new Map((progress?.requirements||[]).map(row=>[row.id,row]));
  const work=open.map(req=>{
    const step=steps.get(req.id);
    const allocations=req.allocations.map(row=>({id:row.allocation_id,date:row.work_date,hours:row.minutes/60,
      status:pending?'Schedule pending':row.work_date<today?'Overdue':row.work_date===today?'Due today':'Upcoming'}));
    const past=allocations.filter(row=>row.status==='Overdue');
    const remaining=step?.remaining;
    return {id:req.id,name:req.name,allocations,remainingSeconds:remaining?.seconds??null,
      remainingUncertain:remaining?.uncertain??true,unscheduled:!pending&&!allocations.length,
      overdueSeconds:past.length&&!remaining?.uncertain&&remaining?.seconds!=null?Math.min(remaining.seconds,
        past.reduce((sum,row)=>sum+row.hours*3600,0)):null};
  });
  const overdueCook=Boolean(!batch.closed&&!active&&!pending&&batch.cookDate<today&&progress?.schedule.overdueCook);
  const overdueTasks=work.filter(req=>req.allocations.some(row=>row.status==='Overdue'));
  const deadline=Boolean(!pending&&batch.target&&batch.target<today&&open.length);
  const oldest=[...(overdueCook?[batch.cookDate]:[]),...(deadline?[batch.target]:[]),
    ...overdueTasks.flatMap(req=>req.allocations.filter(row=>row.status==='Overdue').map(row=>row.date))].sort()[0]||null;
  const reliable=!pending&&batch.forecastStatus==='complete'&&progress?.expected.laborFraction!=null&&
    progress.confirmed.laborFraction!=null&&!progress.evidence.pending&&!progress.evidence.unlinked&&
    !progress.scopeChanges;
  const behind=active&&reliable&&progress.expected.milestones.some(row=>row.exceededWithoutConfirmation);
  const unscheduled=active&&work.some(row=>row.unscheduled);
  const reasons=[];
  if(batch.forecastStatus!=='complete')reasons.push('A current complete forecast is unavailable. Review requirements, timing rates and quantity conversions.');
  if(progress?.evidence.pending)reasons.push('Recorded labor is awaiting review.');
  if(pending)reasons.push('The authoritative schedule needs review.');
  if(active&&!reliable&&!reasons.length)reasons.push('Reliable finalized labor or compatible forecast evidence is unavailable.');
  if(active&&!progress?.remaining.complete)reasons.push('Some remaining work cannot be estimated reliably.');
  const issues=batch.closed?[]:[...(oldest?['overdue']:[]),...(behind?['behind']:[]),...(unscheduled?['unscheduled']:[]),
    ...(reasons.length?['unknown']:[])];
  const group=issues[0]||(active&&!batch.closed?'on_track':'other');
  const knownOverdue=overdueTasks.filter(row=>row.overdueSeconds!=null);
  return {group,issues,active,work,reasons,oldest,daysOverdue:oldest?(Date.parse(today)-Date.parse(oldest))/86400000:0,
    overdueCount:overdueTasks.length,overdueCook,deadline,next:(open.find(row=>row.designation==='required')||open[0])?.name??null,
    overdueSeconds:knownOverdue.length?knownOverdue.reduce((sum,row)=>sum+row.overdueSeconds,0):null,
    overdueIncomplete:knownOverdue.length!==overdueTasks.length||Boolean(overdueCook||deadline)};
}

module.exports.assess=assess;
module.exports.exceptionLabels=exceptionLabels;
