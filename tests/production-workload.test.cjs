const {test}=require('node:test');
const assert=require('node:assert/strict');
const {calculateWorkload}=require('../server/production-workload');
const today='2026-12-21';
const dates=['2026-12-21','2026-12-22','2026-12-23','2026-12-24'];
const req=(id,processKey,status,allocations=[],dependencies=[])=>({id,name:id,processKey,status,allocations,review:{dependencies}});
const allocation=(id,work_date,minutes,snapshot_id='s')=>({allocation_id:id,work_date,minutes,snapshot_id});
const state=(id,seconds,uncertain=false)=>({id,remaining:{seconds,uncertain}});
function fixture(){
  const requirements=[req('done','cooking','completed',[allocation('completed','2026-12-21',120)]),
    req('pack','packaging','partial',[allocation('past','2026-12-20',120),allocation('future','2026-12-21',180)]),
    req('seal','sealed','ready',[],[{id:'pack',waitHours:24}]),req('unknown','counted','ready')];
  requirements[0].completion={completedAt:'2026-12-20T16:00:00Z'};
  const batch={id:'batch',name:'Product',cookDate:'2026-12-19',priority:1,requirements};
  const progress=new Map([[batch.id,{currentForecast:{id:'s'},schedule:{pending:false},requirements:[state('done',0),state('pack',6*3600),state('seal',3600),state('unknown',null)]}]]);
  const capacity={days:dates.map((date,i)=>({date,available:[2,8,8,8][i],availabilityComplete:true,demandComplete:true,scheduled:i===0?5:0,
    creditedAllocations:i===0?['completed','future']:[],legacy:[],warnings:[]}))};
  return {batches:[batch],progress,calendarTasks:[],capacity,today};
}
test('workload counts scheduled, overdue and unscheduled labor once and projects only remaining backlog',()=>{
  const input=fixture(),before=structuredClone(input),result=calculateWorkload(input);
  assert.equal(result.summary.knownHours,7);
  assert.equal(result.summary.unknownProcesses,1);
  assert.equal(result.summary.scheduledHours,3);
  assert.equal(result.summary.overdueHours,2);
  assert.equal(result.summary.unscheduledHours,2);
  assert.equal(result.days[0].required,3);
  assert.equal(result.days[0].capacity.shortage,1);
  assert.equal(result.summary.shortageDays,1);
  assert.equal(result.days[1].projected.find(row=>row.requirementId==='pack').hours,3);
  assert.equal(result.days[2].projected.length,0);
  assert.equal(result.days[3].projected.find(row=>row.requirementId==='seal').hours,1);
  assert.deepEqual(input,before);
  const filtered=calculateWorkload({...input,filters:{process:'sealed'}});
  assert.equal(filtered.summary.knownHours,1);
  assert.equal(filtered.days[0].available,2);
  assert.equal(filtered.days[0].required,3);
});
test('stale allocations, unknown commitments, facility closures and duplicate calendar tasks stay visible',()=>{
  const input=fixture();
  input.batches[0].requirements[1].allocations.push(allocation('stale','2026-12-22',60,'old'));
  input.capacity.days[1].available=0;
  input.calendarTasks=[{batchId:'batch',requirementId:'unknown',taskId:'t',date:dates[2],hours:2},{batchId:'batch',requirementId:'unknown',taskId:'t',date:dates[2],hours:2}];
  input.capacity.days[2].scheduled=2;input.capacity.days[2].legacy=[input.calendarTasks[0]];
  const result=calculateWorkload(input);
  assert.equal(result.days[2].unknown,1);
  assert.equal(result.days[2].required,2);
  assert.equal(result.days[1].projected.length,0);
  assert.match(result.rows.find(row=>row.requirementId==='pack').projectionReason,/review/);
  assert.match(result.rows.find(row=>row.requirementId==='unknown').blocked.join(),/Duplicate/);
  assert.equal(result.rows.find(row=>row.requirementId==='seal').projectedRemaining,1);
});
