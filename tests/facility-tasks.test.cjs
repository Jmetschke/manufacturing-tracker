const {test}=require('node:test');
const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {reconcileDay,updateTask}=require('../server/facility-tasks');
const model=require('../public/facility-task-model');
const {legacyAllocations,compare}=require('../server/production-capacity');
const date='2026-12-19';
const task=()=>({facilityTask:true,facilityTaskId:randomUUID(),text:'Deep cleaning',scheduleDate:date,days:2,totalHours:5,assignments:[],item:'',units:0});

test('facility multiday hours include weekend dates, assignments and unassigned hours exactly once',()=>{
  const work=task();
  work.assignments=[{dayIndex:0,employee:'Alex',hours:3}];
  const lines=legacyAllocations([{schedule_date:date,tasks:{tasks:[work]}}],value=>value,date,'2026-12-20',name=>name==='Alex'?1:null);
  assert.deepEqual(lines.map(row=>[row.date,row.hours,row.facility,row.batchId]),[[date,3,true,null],['2026-12-20',2,true,null]]);
  assert.equal(lines.reduce((sum,row)=>sum+row.hours,0),5);
  assert.equal(compare(40,32+lines.reduce((sum,row)=>sum+row.hours,0),true,true).unused,3);
  work.assignments=[];work.facilityEmployeeId=1;work.facilityEmployee='Alex';
  assert.deepEqual(model.plannedDays(work,date).map(row=>row.hours),[2.5,2.5]);
});

test('facility completion and actual person-hours remain independent of production and preserve history',()=>{
  const work=task(),payload={tasks:[work]};
  const base={sourceDate:date,activeDate:date,taskIndex:0,taskId:work.facilityTaskId,taskName:work.text};
  const record={...base,actualHours:1.25,requestId:randomUUID()};
  updateTask(payload,record,'Employee','2026-12-19T18:00:00Z');
  updateTask(payload,record,'Employee','2026-12-19T18:01:00Z');
  assert.equal(work.facilityHistory.length,1);assert.deepEqual(work.completedDates,[]);
  updateTask(payload,{...base,completed:true,requestId:randomUUID()},'Employee','2026-12-19T18:01:00Z');
  assert.deepEqual(work.completedDates,[date]);assert.equal(work.facilityActuals[date].hours,1.25);
  updateTask(payload,{...base,completed:false,requestId:randomUUID()},'Administrator','2026-12-19T18:02:00Z');
  const incoming={tasks:[{...work,text:'Cleaning renamed',facilityActuals:{},facilityHistory:[]}]};
  reconcileDay(incoming,payload);assert.deepEqual(incoming.tasks[0].facilityActuals,work.facilityActuals);
  assert.equal(incoming.tasks[0].facilityHistory.length,3);
  const removed={tasks:[]};reconcileDay(removed,payload);assert.deepEqual(removed.facilityArchivedTasks,[work]);
  assert.throws(()=>reconcileDay({tasks:[{...task(),item:'Production product'}]},{tasks:[]}),/production items/);
  assert.throws(()=>updateTask({tasks:[{...work,batch_id:randomUUID()}]},{...base,completed:true,requestId:randomUUID()},'Employee','2026-12-19T18:03:00Z'),/changed/);
});
