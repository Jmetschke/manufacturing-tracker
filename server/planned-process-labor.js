// Date-specific open labor is stored on the authoritative standardized calendar
// task. An empty array deliberately leaves that process unscheduled; absence
// retains the existing automatic/default-date behavior.
const {date,fail}=require('./production-requirement-config');
const EPSILON=.05; // person-seconds; tolerate display rounding only
function normalize(entries){
  if(!Array.isArray(entries)||entries.length>366)throw fail('Choose up to 366 work dates for each process.');
  const dates=new Set();return entries.map(row=>{const day=date(row?.date,false),seconds=row.seconds;if(dates.has(day)||typeof seconds!=='number'||!Number.isFinite(seconds)||seconds<=0||seconds>360000000)throw fail('Choose a unique work date and positive person-hours.');dates.add(day);return {date:day,seconds};}).sort((a,b)=>a.date.localeCompare(b.date));
}
const isExplicit=task=>Array.isArray(task?.plannedLaborAllocations);
const total=rows=>rows.reduce((sum,row)=>sum+row.seconds,0);
function apply(task,rows){
  const allocations=normalize(rows);task.plannedLaborAllocations=allocations;task.scheduleDate=allocations[0]?.date||'';task.workDates=allocations.map(row=>row.date);task.days=Math.max(1,allocations.length);task.totalHours=total(allocations)/3600;task.generatedTaskPlanned=true;return task;
}
function move(rows,source,target){const amount=rows.find(row=>row.date===source);if(!amount)throw fail('The selected labor allocation changed. Refresh the schedule.',409);const result=rows.filter(row=>row.date!==source).map(row=>({...row})),existing=result.find(row=>row.date===target);if(existing)existing.seconds+=amount.seconds;else result.push({date:target,seconds:amount.seconds});return normalize(result);}
module.exports={EPSILON,normalize,isExplicit,total,apply,move};
