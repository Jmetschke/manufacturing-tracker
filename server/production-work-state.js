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
  for(const row of batch.worklist||[])if(outstanding(row)&&!batch.requirements.some(req=>req.id===row.id))open.push({...row,designation:'required',allocations:[]});
  const steps=new Map((progress?.requirements||[]).map(row=>[row.id,row]));
  const work=open.map(req=>{
    const step=steps.get(req.id);
    const allocations=req.allocations.map(row=>({id:row.allocation_id,date:row.work_date,hours:row.minutes/60,
      status:pending?'Schedule pending':row.work_date<today?'Overdue':row.work_date===today?'Due today':'Upcoming'}));
    for(const task of batch.scheduledTasks||[])if(task.id===req.id&&!task.completed){
      for(const entry of scheduledDays(task))if(!allocations.some(row=>row.date===entry.date))allocations.push({id:task.id,date:entry.date,hours:entry.hours,status:pending?'Schedule pending':entry.date<today?'Overdue':entry.date===today?'Due today':'Upcoming'});
    }
    const confirmationOnly=step?.completionUnconfirmed&&step.remaining?.seconds===0;
    if(confirmationOnly)for(const row of allocations)row.status='Completion Unconfirmed — Full Labor Recorded';
    const past=allocations.filter(row=>row.status==='Overdue');
    const remaining=step?.remaining;
    const partial=remaining?.seconds!=null&&allocations.length&&allocations.every(row=>row.hours!=null)&&allocations.reduce((sum,row)=>sum+row.hours*3600,0)<remaining.seconds-.05;
    return {id:req.id,name:req.name,allocations,remainingSeconds:remaining?.seconds??null,
      remainingUncertain:remaining?.uncertain??true,completionUnconfirmed:Boolean(step?.completionUnconfirmed),unscheduled:!confirmationOnly&&!pending&&(!allocations.length||partial),
      overdueSeconds:past.length&&past.every(row=>row.hours!=null)&&!remaining?.uncertain&&remaining?.seconds!=null?Math.min(remaining.seconds,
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
  const fullLabor=batch.planningEstimate?.full?.valid;
  const activeEstimate=batch.planningEstimate?.rows?.length&&batch.planningEstimate.rows.every(row=>row.laborSeconds!=null);
  if(batch.forecastStatus!=='complete'&&!activeEstimate&&!fullLabor)reasons.push('A current complete labor estimate is unavailable. Review production requirements.');
  if(progress?.evidence.pending)reasons.push('Recorded labor is awaiting review.');
  if(pending)reasons.push('The authoritative schedule needs review.');
  if(active&&!reliable&&!reasons.length&&!fullLabor&&!activeEstimate)reasons.push('Reliable finalized labor or compatible forecast evidence is unavailable.');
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


// Calendar task dates and independent allocations are both scheduling evidence.
function scheduledDays(task,{includeArchived=false}={}){
  const archive=require('./legacy-task-archive');
  return includeArchived?archive.allDays(task):archive.activeDays(task);
}
function dueWork(batch,today){
  if(batch.closed||batch.duplicate||batch.missingCalendar||batch.legacyAssignmentsArchived)return [];
  const applicable=(batch.worklist||[]).filter(row=>!['cancelled','closed','not_applicable'].includes(row.status));
  const unfinished=new Set(applicable.filter(outstanding).map(row=>row.id));
  for(const req of batch.requirements||[])if(req.review?.reworkSeconds>0)unfinished.add(req.id);
  const due=new Set();
  for(const req of batch.requirements||[])if(unfinished.has(req.id)&&req.allocations?.some(row=>row.work_date===today))due.add(req.id);
  for(const task of batch.scheduledTasks||[])if(!task.completed&&unfinished.has(task.id)&&scheduledDays(task).some(row=>row.date===today))due.add(task.id);
  return [...due];
}
module.exports.dueWork=dueWork;
module.exports.scheduledDays=scheduledDays;


// Calendar presentation uses permanent identity and work date, never product text.
function calendarCards(batches,from,to,{includeOwner=false}={}){
  const cards=[];
  for(const batch of batches){
    if(batch.missingCalendar||batch.duplicate)continue;
    const byDate=new Map();
    const historicalComplete=!batch.processPlan&&batch.checklist?.total>0&&batch.checklist.checked===batch.checklist.total&&(batch.scheduledTasks||[]).every(task=>task.completed);
    function card(date){
      if(!/^\d{4}-\d{2}-\d{2}$/.test(date||''))return null;
      if(!byDate.has(date))byDate.set(date,{batchId:batch.id,permanent:batch.permanent,product:batch.name,
        brand:batch.brand,number:batch.number,quantity:batch.quantity,basis:batch.basis,cookDate:batch.cookDate,date,tasks:[],
        transitionRequired:false,schedulingConflict:Boolean(batch.legacyProductionHistory?.schedulingConflict),originalWorkDates:batch.legacyProductionHistory?.originalDates||[],archivedAssignmentCount:batch.archivedAssignmentCount||0,legacyAssignmentsArchived:Boolean(batch.legacyAssignmentsArchived),profileReviewRequired:Boolean(batch.processPlan?.provisional)});
      return byDate.get(date);
    }
    const cook=card(batch.cookDate);
    if(cook)cook.moveCook=!batch.closed&&!historicalComplete&&!batch.legacyAssignmentsArchived&&!batch.checklist?.steps?.cooking&&!batch.requirements.some(row=>row.processKey==='cooking'&&terminal.has(row.status))&&!batch.scheduledTasks?.some(row=>row.name==='Cooking'&&row.completed);
    function merge(date,id,name,completed,checklistId,generated,allocation){
      const group=card(date);if(!group)return;
      let task=group.tasks.find(row=>row.id===id);
      if(!task){task={id,name,completed,checklistIds:[],generated:false,generatedAssignments:[],allocations:[]};group.tasks.push(task);}
      task.completed=task.completed&&completed;
      if(checklistId&&!task.checklistIds.includes(checklistId))task.checklistIds.push(checklistId);
      if(generated){
        task.generated=true;
        if(!task.generatedAssignments.some(row=>row.taskId===generated.taskId&&row.startDate===generated.startDate))task.generatedAssignments.push(generated);
      }
      if(allocation&&!task.allocations.some(row=>row.allocationId===allocation.allocationId))task.allocations.push(allocation);
    }
    for(const scheduled of batch.scheduledTasks||[]){
      for(const day of scheduledDays(scheduled)){
        const req=batch.requirements.find(row=>row.id===scheduled.id||
          row.allocations?.some(allocation=>allocation.work_date===day.date&&allocation.legacy_task_id===scheduled.taskId));
        const id=req?.id||scheduled.id;
        if(!id)continue;
        const name=scheduled.name||req?.name||batch.worklist?.find(row=>row.id===scheduled.id)?.name||'Production task';
        const completed=batch.closed||scheduled.completed||terminal.has(req?.status)&&!outstanding(req);
        merge(day.date,id,name,completed,scheduled.id,{taskId:scheduled.taskId,startDate:scheduled.date,days:scheduled.days,dayIndex:day.dayIndex,completed,hours:day.hours??(scheduled.standard&&Number(scheduled.days||1)===1?req?.forecast??null:null),planned:Array.isArray(scheduled.plannedLaborAllocations)});
      }
    }
    for(const req of batch.requirements||[])for(const allocation of req.allocations||[]){
      const day=allocation.work_date;
      const completed=batch.closed||!outstanding(req);
      merge(day,req.id,req.name,completed,req.id,false,
        {allocationId:allocation.allocation_id,batchId:batch.id,requirementId:req.id,date:day,hours:allocation.minutes/60,completed});
    }
    if(cook&&batch.processPlan&&cook.tasks.length&&!cook.tasks.some(task=>task.id===batch.requirements.find(row=>row.processKey==='cooking')?.id))cook.moveCook=false;
    const assignedDates=[...byDate.values()].filter(group=>group.tasks.length).map(group=>({date:group.date,taskCount:group.tasks.length})).sort((a,b)=>a.date.localeCompare(b.date));
    const assignedIds=new Set([...byDate.values()].flatMap(group=>group.tasks.map(task=>task.id)));
    const unscheduled=(batch.processPlan?batch.requirements:batch.scheduledTasks||[]).filter(task=>
      !assignedIds.has(task.id)&&!terminal.has(task.status)&&!task.completed).length;
    for(const group of byDate.values()){
      if(group.date<from||group.date>to||!includeOwner&&!group.tasks.length&&assignedDates.length)continue;
      group.unscheduledTasks=unscheduled;
      for(const task of group.tasks){const booked=task.allocations.length?task.allocations:task.generatedAssignments;task.plannedHours=booked.length&&booked.every(row=>row.hours!=null)?booked.reduce((sum,row)=>sum+row.hours,0):null;}
      group.kind=group.tasks.length?'assigned-work':'batch-date';
      group.isBatchDate=group.date===batch.cookDate;
      group.otherWorkDates=assignedDates.filter(work=>work.date!==group.date);
      group.movable=!batch.closed&&!historicalComplete&&!batch.legacyAssignmentsArchived&&(group.moveCook||group.tasks.some(task=>task.generatedAssignments.some(row=>row.taskId&&!row.completed)||task.allocations.some(row=>!row.completed)))||false;
      group.completed=batch.closed||historicalComplete||(!group.moveCook&&group.tasks.length>0&&group.tasks.every(task=>task.completed));
      cards.push(group);
    }
  }
  return cards.sort((a,b)=>a.date.localeCompare(b.date)||a.cookDate.localeCompare(b.cookDate)||
    a.brand.localeCompare(b.brand)||(a.number??0)-(b.number??0)||a.batchId.localeCompare(b.batchId));
}
module.exports.calendarCards=calendarCards;
