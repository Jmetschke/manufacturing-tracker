const {test}=require('node:test');
const assert=require('node:assert/strict');
const {assess,started}=require('../server/production-work-state');
const today='2026-12-17';
const req=(id,dates=[],status='ready')=>({id,name:id,designation:'required',status,allocations:dates.map((date,i)=>
  ({allocation_id:id+i,work_date:date,minutes:90}))});
const batch=(...requirements)=>({requirements,cookDate:'2026-12-14',forecastStatus:'complete'});
const progress=(milestones=[],requirements=[])=>({expected:{actualSeconds:3600,laborFraction:.25,milestones},
  confirmed:{laborFraction:.1},schedule:{},evidence:{output:[]},remaining:{complete:true},requirements});
test('an older active cook with upcoming work stays on track and a new future cook is unstarted',()=>{
  const older=batch(req('Packing',['2026-12-18']));
  assert.equal(assess(older,progress(),today).group,'on_track');
  assert.equal(started({...older,cookDate:'2026-12-20'},undefined),false);
});
test('overdue allocation dates drive urgency and overdue labor is capped once per requirement',()=>{
  const older=batch(req('Packing',['2026-12-14','2026-12-15']),req('Finish'));
  const model=progress([{exceededWithoutConfirmation:true}],[{id:'Packing',remaining:{seconds:5000,uncertain:false}}]);
  const initial=assess(older,model,today);
  assert.equal(initial.group,'overdue');
  assert.deepEqual(initial.issues,['overdue','behind','unscheduled']);
  assert.equal(initial.daysOverdue,3);
  assert.equal(initial.overdueCount,1);
  assert.equal(initial.overdueSeconds,5000);
  older.requirements[0]=req('Packing',['2026-12-18']);
  assert.equal(assess(older,model,today).group,'behind');
});
test('overdue unstarted cooks, unknown forecasts, and administrative closure are distinct',()=>{
  const pending={...progress(),expected:{actualSeconds:null,milestones:[]},schedule:{overdueCook:true}};
  assert.equal(assess(batch(req('Cook')),pending,today).overdueCook,true);
  assert.equal(assess({...batch(req('Cook',['2026-12-18'])),forecastStatus:'missing'},progress(),today).group,'unknown');
  assert.equal(assess({...batch(req('Cook')),closed:true},progress(),today).group,'other');
  assert.equal(started(batch({...req('Cancelled'),completion:{status:'cancelled'}})),false);
});

test('daily worklist includes each unfinished explicitly scheduled requirement once and excludes unrelated records',()=>{
  const {dueWork}=require('../server/production-work-state');
  const model={requirements:[req('Packing',[today,today]),req('Count',['2026-12-18']),req('Cooking',[today],'completed')],worklist:[{id:'Packing',status:'ready'},{id:'Count',status:'ready'},{id:'Cooking',status:'completed'},{id:'Seal',status:'ready'}],scheduledTasks:[{id:'Packing',date:today,days:1,standard:true},{id:'Seal',date:today,days:1,standard:true}],cookDate:'2026-12-14'};
  assert.deepEqual(dueWork(model,today),['Packing','Seal']);
  assert.deepEqual(dueWork({...model,closed:true},today),[]);
  assert.deepEqual(dueWork({...model,missingCalendar:true},today),[]);
  assert.deepEqual(dueWork({...model,requirements:[],scheduledTasks:[]},today),[]);
  assert.deepEqual(dueWork({...model,worklist:model.worklist.map(row=>({...row,status:'completed'}))},today),[]);
  assert.deepEqual(dueWork({...model,worklist:model.worklist.map(row=>({...row,status:'completed'})),requirements:[{...req('Cooking',[today],'completed'),review:{reworkSeconds:3600}}]},today),['Cooking']);
});

test('calendar cards group by permanent batch and date, merge generated and independent requirement assignments and retain completed tasks',()=>{
  const {calendarCards}=require('../server/production-work-state');
  const next='2026-12-18';
  const first={id:'batch-a',permanent:true,name:'Same product',brand:'hijnx',number:1,quantity:100,cookDate:today,
    scheduledTasks:[{id:'cooking',taskId:'generated-cook',name:'Cooking',date:today,standard:true,days:1,completed:true},
      {id:'packing',taskId:'generated-pack',name:'Packaging',date:next,standard:true,days:1,completed:false}],
    requirements:[req('cooking',[today],'completed'),req('packing',[today,next,next])]};
  const second={...first,id:'batch-b',number:2,scheduledTasks:[],requirements:[req('packing',[today])]};
  const cards=calendarCards([first,second],today,next);
  assert.equal(cards.length,3);
  const current=cards.find(row=>row.batchId==='batch-a'&&row.date===today);
  assert.deepEqual(current.tasks.map(row=>row.id),['cooking','packing']);
  assert.equal(current.tasks[0].completed,true);
  assert.equal(current.tasks[0].allocations.length,1);
  const tomorrow=cards.find(row=>row.batchId==='batch-a'&&row.date===next);
  assert.deepEqual(tomorrow.tasks.map(row=>row.id),['packing']);
  assert.equal(tomorrow.tasks[0].allocations.length,2);
  assert.equal(cards.filter(row=>row.date===today).length,2);
});

test('batch date cards distinguish an unassigned date from the actual work dates even outside the visible range',()=>{
  const {calendarCards}=require('../server/production-work-state');
  const model={id:'batch',permanent:true,name:'Legacy product',brand:'hijnx',number:1,quantity:7500,cookDate:'2027-01-04',
    requirements:[],scheduledTasks:[{id:'task',taskId:'task',name:'Packaging',date:'2027-01-07',days:1,completed:false}]};
  assert.deepEqual(calendarCards([model],'2027-01-04','2027-01-04'),[]);
  const [anchor]=calendarCards([model],'2027-01-04','2027-01-04',{includeOwner:true});
  assert.equal(anchor.kind,'batch-date');
  assert.equal(anchor.isBatchDate,true);
  assert.deepEqual(anchor.tasks,[]);
  assert.deepEqual(anchor.otherWorkDates,[{date:'2027-01-07',taskCount:1}]);
  const [work]=calendarCards([model],'2027-01-07','2027-01-07');
  assert.equal(work.kind,'assigned-work');
  assert.equal(work.isBatchDate,false);
  assert.equal(work.batchId,anchor.batchId);
  assert.equal(work.cookDate,anchor.cookDate);
  assert.deepEqual(work.tasks.map(task=>task.name),['Packaging']);
  assert.deepEqual(work.otherWorkDates,[]);
});
