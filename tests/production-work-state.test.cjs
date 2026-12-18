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
