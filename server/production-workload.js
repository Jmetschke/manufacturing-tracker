const {compare}=require('./production-capacity');
const {instant}=require('./production-availability');
const {PROCESSES}=require('./standard-processes');

const epsilon=1e-8;
const key=(batch,id)=>JSON.stringify([batch,id]);
const valid=value=>typeof value==='number'&&Number.isFinite(value)&&value>=0;
const sum=rows=>rows.reduce((total,row)=>total+(row.hours??0),0);

function calculateWorkload({batches,progress,calendarTasks,capacity,today,location='IL',filters={}}){
  const rows=[], commitments=[], warnings=[];
  const byRequirement=new Map(),byTask=new Map();
  for(const task of calendarTasks){
    if(!task.batchId||!task.requirementId)continue;
    const id=key(task.batchId,task.requirementId);
    if(!byTask.has(id))byTask.set(id,[]);
    byTask.get(id).push(task);
  }
  for(const batch of batches){
    if(batch.historical||batch.duplicate||batch.missingCalendar){
      if(!batch.closed&&!batch.historical){
        warnings.push({batchId:batch.id,reason:'Unresolved batch identity or calendar'});
        rows.push({batchId:batch.id,product:batch.name,requirementId:null,name:'Unresolved batch identity or calendar',processKey:null,priority:batch.priority||2,status:'unresolved',cookDate:batch.cookDate,hours:null,uncertain:true,completed:false,dependencies:[],scheduled:[],unallocatedHours:null,unscheduledUnknown:true,blocked:['Unresolved identity']});
      }
      continue;
    }
    const model=progress.get(batch.id);
    if(!model)continue;
    if(batch.review?.status==='closed'||batch.review?.status==='cancelled')continue;
    const requirements=new Map(model.requirements.map(row=>[row.id,row]));
    const legacyReference=!batch.processPlan&&!batch.requirements.some(row=>row.processKey);
    for(const requirement of batch.requirements){
      if(['cancelled','not_applicable','closed'].includes(requirement.status))continue;
      const state=requirements.get(requirement.id),remaining=state?.remaining;
      const completed=requirement.status==='completed'&&!(requirement.review?.reworkSeconds>0);
      const hours=completed?0:!legacyReference&&valid(remaining?.seconds)?remaining.seconds/3600:null;
      const row={batchId:batch.id,product:batch.name,itemId:batch.itemId,batchNumber:batch.number,requirementId:requirement.id,name:requirement.name,
        processKey:requirement.processKey||null,phase:requirement.phase,priority:batch.priority||2,
        status:requirement.status,completionUnconfirmed:state?.completionUnconfirmed||false,rateProvenance:state?.rateProvenance||requirement.rateProvenance||null,quantity:batch.quantity,basis:batch.basis,cookDate:batch.cookDate,deadline:batch.target||null,hours,
        uncertain:!completed&&(!remaining||remaining.uncertain||remaining.conflict),completed,
        completedAt:requirement.completion?.completedAt||null,forecastId:model.currentForecast?.id||null,
        dependencies:requirement.review?.dependencies||[],pending:model.schedule?.pending||false,
        scheduled:[],unallocatedHours:hours,unscheduledUnknown:false,blocked:legacyReference?['Legacy batch requires standardized transition']:[]};
      rows.push(row);byRequirement.set(key(batch.id,requirement.id),row);
      if(completed)continue;
      const dated=new Map(),plannedDates=new Set(),seenTasks=new Set(),allocations=requirement.allocations||[];
      const approved=allocations.filter(entry=>entry.snapshot_id===row.forecastId);
      if(approved.length!==allocations.length)row.blocked.push('Superseded allocation requires reconciliation');
      const tasks=byTask.get(key(batch.id,requirement.id))||[];
      if(calendarTasks.some(task=>task.batchId===batch.id&&task.generated&&!task.requirementId&&task.hours>0&&
        !(batch.requirements||[]).some(req=>req.allocations?.some(entry=>entry.legacy_task_id===task.taskId))))row.blocked.push('Legacy calendar work needs an explicit requirement relationship');
      // Explicit reviewed allocations take precedence over generated calendar hours.
      for(const entry of approved){
        if(!dated.has(entry.work_date))dated.set(entry.work_date,0);
        dated.set(entry.work_date,dated.get(entry.work_date)+entry.minutes/60);
      }
      if(!allocations.length){
        for(const task of tasks){
          const taskKey=key(task.taskId,task.date);
          if(seenTasks.has(taskKey)){row.blocked.push('Duplicate calendar task identity');continue;}
          seenTasks.add(taskKey);
          if(task.unresolved)row.blocked.push('Calendar allocation requires review');
          if(task.planningAllocation)plannedDates.add(task.date);
          if(task.hours>0||hours===null||task.confirmedDate)dated.set(task.date,(dated.get(task.date)||0)+(task.hours|| (task.confirmedDate&&hours!==null?hours:0)));
        }
      }else if(tasks.some(task=>task.hours>0&&!approved.some(entry=>entry.legacy_task_id===task.taskId)))row.blocked.push('Calendar and forecast allocations require reconciliation');
      let left=hours;
      for(const [date,planned] of [...dated].sort((a,b)=>a[0].localeCompare(b[0]))){
        const amount=left===null?null:Math.min(left,planned);
        if(amount===null||amount>epsilon||plannedDates.has(date)&&hours>epsilon){
          const allocation={date,hours:amount,classification:date<today?'overdue':'scheduled',committedHours:amount===null||plannedDates.has(date)?planned:amount,batchId:row.batchId,requirementId:row.requirementId,explicitPlanning:plannedDates.has(date)};
          row.scheduled.push(allocation);commitments.push(allocation);
        }
        if(left!==null)left=Math.max(0,left-amount);
        if(amount!==null&&planned>amount+epsilon)row.blocked.push('Confirmed allocation exceeds remaining labor');
      }
      row.unallocatedHours=left;
      row.unscheduledUnknown=left===null&&!row.scheduled.length;
    }
    if(!batch.requirements.length&&!batch.closed)rows.push({batchId:batch.id,product:batch.name,requirementId:null,name:legacyReference?'Legacy batch requires standardized transition':'Unresolved production requirements',processKey:null,priority:batch.priority||2,status:'unresolved',cookDate:batch.cookDate,hours:null,uncertain:true,completed:false,dependencies:[],scheduled:[],unallocatedHours:null,unscheduledUnknown:true,blocked:[legacyReference?'Legacy batch requires standardized transition':'No applicable requirements']});
  }

  const dates=capacity.days.map(day=>{
    const assigned=commitments.filter(row=>row.date===day.date);
    // Existing capacity credits include ordinary work and legacy commitments.
    // Subtract only the portion positively identified as the same requirement.
    const accounted=new Set(day.creditedAllocations||[]);
    const replaced=new Set();
    let recognized=0;
    for(const batch of batches)for(const req of batch.requirements){
      if(!byRequirement.has(key(batch.id,req.id)))continue;
      for(const alloc of req.allocations||[])if(alloc.work_date===day.date&&accounted.has(alloc.allocation_id)){recognized+=day.creditedAllocationHours?.[alloc.allocation_id]??alloc.minutes/60;if(alloc.legacy_task_id)replaced.add(alloc.legacy_task_id);}
    }
    for(const entry of day.legacy||[])if(entry.requirementId&&byRequirement.has(key(entry.batchId,entry.requirementId))&&!replaced.has(entry.taskId)&&!batches.find(batch=>batch.id===entry.batchId)?.requirements.find(req=>req.id===entry.requirementId)?.allocations?.length)recognized+=entry.hours;
    const other=Math.max(0,day.scheduled-recognized);
    const required=other+assigned.reduce((total,row)=>total+row.committedHours,0);
    return {date:day.date,available:day.available,availabilityComplete:day.availabilityComplete,otherHours:other,facilityHours:day.scheduledFacility??0,
      required,unknown:assigned.filter(row=>row.hours===null).length,facility:day.facility,
      capacity:compare(day.available,required,day.availabilityComplete,assigned.every(row=>row.hours!==null)&&day.demandComplete),
      projected:[],remainingCapacity:day.availabilityComplete&&day.available!==null&&!day.warnings?.some(message=>/unambiguous|unavailable, stale|duplicate|unresolved batch identity/i.test(message))?Math.max(0,day.available-required):null};
  });
  const projected=[],finish=new Map(),pending=new Map();
  for(const row of rows){
    const id=key(row.batchId,row.requirementId);
    if(row.completed){if(row.completedAt)finish.set(id,Date.parse(row.completedAt));continue;}
    const future=row.scheduled.filter(entry=>entry.classification==='scheduled');
    const overdue=row.scheduled.filter(entry=>entry.classification==='overdue');
    const left=row.hours===null?null:row.unallocatedHours+sum(overdue);
    const last=future.map(entry=>entry.date).sort().at(-1);
    const end=last?instant(last,'24:00',location):null;
    if(row.hours===null||row.pending||row.blocked.length){row.projectionReason=row.hours===null?'Unknown remaining labor':row.pending?'Rescheduling pending':'Allocation requires review';continue;}
    if(left<=epsilon){if(end!==null)finish.set(id,end);continue;}
    pending.set(id,{row,left,end});
  }
  const ordered=[...pending.values()].sort((a,b)=>a.row.priority-b.row.priority||(a.row.deadline||'9999').localeCompare(b.row.deadline||'9999')||a.row.cookDate.localeCompare(b.row.cookDate));
  for(const day of dates){
    if(day.date<today||day.remainingCapacity===null||day.unknown||day.remainingCapacity<=epsilon)continue;
    const start=instant(day.date,'00:00',location),end=instant(day.date,'24:00',location);
    for(const item of ordered){
      const {row}=item,id=key(row.batchId,row.requirementId);
      if(item.left<=epsilon||day.date<row.cookDate)continue;
      if(row.dependencies.some(dep=>!finish.has(key(row.batchId,dep.id))||finish.get(key(row.batchId,dep.id))+(dep.waitHours||0)*3600000>start))continue;
      const hours=Math.min(item.left,day.remainingCapacity);
      if(hours<=epsilon)break;
      const entry={date:day.date,hours,batchId:row.batchId,requirementId:row.requirementId,afterDeadline:Boolean(row.deadline&&day.date>row.deadline)};
      projected.push(entry);day.projected.push(entry);day.remainingCapacity-=hours;item.left-=hours;
      if(item.left<=epsilon)finish.set(id,Math.max(end,item.end||0));
    }
  }
  for(const item of ordered){
    item.row.projectedRemaining=Math.max(0,item.left);
    if(item.left>epsilon)item.row.projectionReason=item.row.dependencies.some(dep=>!finish.has(key(item.row.batchId,dep.id)))?'Prerequisite completion unresolved':'Beyond planning horizon or insufficient capacity';
  }
  const matches=row=>(!filters.product||row.product.toLowerCase().includes(String(filters.product).toLowerCase()))&&
    (!filters.batch||row.batchId.toLowerCase().includes(String(filters.batch).toLowerCase()))&&(!filters.process||row.processKey===filters.process)&&(!filters.status||row.status===filters.status);
  const selected=rows.filter(matches),keys=new Set(selected.map(row=>key(row.batchId,row.requirementId)));
  const selectedCommitments=commitments.filter(row=>keys.has(key(row.batchId,row.requirementId)));
  const selectedProjected=projected.filter(row=>keys.has(key(row.batchId,row.requirementId)));
  for(const day of dates){
    day.filtered=selectedCommitments.filter(row=>row.date===day.date);
    day.filteredProjected=selectedProjected.filter(row=>row.date===day.date);
    day.processHours=Object.fromEntries(PROCESSES.map(process=>[process.key,sum(day.filtered.filter(entry=>byRequirement.get(key(entry.batchId,entry.requirementId))?.processKey===process.key))]));
  }
  const known=selected.filter(row=>row.hours!==null),unknown=selected.filter(row=>row.hours===null);
  return {today,rows:selected,days:dates,warnings,processes:PROCESSES,summary:{
    knownHours:known.reduce((total,row)=>total+row.hours,0),unknownProcesses:unknown.length,unknownBatches:new Set(unknown.map(row=>row.batchId)).size,
    uncertainProcesses:selected.filter(row=>row.uncertain&&!row.completed).length,
    scheduledHours:sum(selectedCommitments.filter(row=>row.classification==='scheduled')),overdueHours:sum(selectedCommitments.filter(row=>row.classification==='overdue')),
    unscheduledHours:selected.reduce((total,row)=>total+(row.unallocatedHours??0),0),
    projectedHours:sum(selectedProjected),unprojectedHours:selected.reduce((total,row)=>total+(row.projectedRemaining??(row.projectionReason&&row.hours!==null?row.unallocatedHours+sum(row.scheduled.filter(entry=>entry.classification==='overdue')):0)),0),
    available:dates.some(day=>day.available!==null)?dates.reduce((total,day)=>total+(day.available??0),0):null,availabilityIncompleteDays:dates.filter(day=>!day.availabilityComplete).length,
    periodScheduledHours:sum(selectedCommitments.filter(row=>dates.some(day=>day.date===row.date))),required:dates.reduce((total,day)=>total+day.required,0),shortageDays:dates.filter(day=>day.capacity.shortage>epsilon).length}};
}
module.exports={calculateWorkload};
