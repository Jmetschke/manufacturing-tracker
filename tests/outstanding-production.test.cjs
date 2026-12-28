const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const createWork = require('../server/outstanding-production');
const createCapacity = require('../server/production-capacity');
const { updateBatchChecklist } = require('../server/batch-checklist');
const { estimateRequirement } = require('../server/production-forecast');
const monday='2026-12-07', tuesday='2026-12-08', wednesday='2026-12-09', thursday='2026-12-10';
const req=body=>({...body,requestId:randomUUID()});

async function fixture(t) {
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE employee_choices(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
    INSERT INTO employee_choices VALUES(1,'Alex',1),(2,'Sam',1);
    CREATE TABLE employee_name_aliases(name TEXT,employee_id INTEGER);
    CREATE TABLE production_forecast_snapshots(id TEXT PRIMARY KEY,batch_id TEXT,item_id INTEGER,revision INTEGER,snapshot_json TEXT);
    CREATE TABLE time_logs(id INTEGER,quantity INTEGER);INSERT INTO time_logs VALUES(1,5000);`);
  const batch=randomUUID(), old=randomUUID(), ambiguous=randomUUID(), keys=[randomUUID(),randomUUID(),randomUUID()];
  const calendar=[
    {schedule_date:monday,tasks:{batchHijnx:[{batch_id:batch,item:'Main',units:'5000'}]}},
    {schedule_date:'2026-10-01',tasks:{batchHijnx:[{batch_id:old,item:'Older',units:'20'},{batch_id:ambiguous,item:'Unknown',checklist:{cooking:true}}]}}
  ];
  const before=JSON.stringify(calendar);
  let pending=Promise.resolve();
  const dependencies={
    allSql:async(sql,args=[])=>db.prepare(sql).all(...args),getSql:async(sql,args=[])=>db.prepare(sql).get(...args),
    runSql:async(sql,args=[])=>db.prepare(sql).run(...args),
    withTransaction(fn){const work=pending.then(async()=>{db.exec('BEGIN');try{const result=await fn(db);db.exec('COMMIT');return result;}
      catch(error){db.exec('ROLLBACK');throw error;}});pending=work.catch(()=>{});return work;},
    clock:()=>new Date('2026-12-07T13:00:00Z'),calendarRows:async()=>calendar,parseCalendar:value=>value,
    requireAdmin:(req,res)=>req.admin||(res.status(403).json({}),false)
  };
  const row=(id,label,day,lines)=>({id:randomUUID(),batch_id:id,item_id:1,revision:1,batch:{id,date:day,state:'same',label,quantity:id===batch?5000:20},
    estimate:{version:1,knownLaborSeconds:lines.reduce((sum,line)=>sum+line.laborSeconds,0),
      totalLaborSeconds:lines.reduce((sum,line)=>sum+line.laborSeconds,0),rows:lines,pending:[]}});
  const line=(id,name,phase,amount)=>({id,name,phase,laborSeconds:amount*3600,laborBasis:'piece',laborQuantity:5000});
  const main=row(batch,'Main',monday,[line(keys[0],'Cook','Cooking',5),line(keys[1],'Process','Processing',15),line(keys[2],'Pack','Packaging',20)]);
  const elder=row(old,'Older','2026-10-01',[line(randomUUID(),'Older step','Processing',10)]);
  const latest=[main,elder];
  const persist=record=>db.prepare('INSERT INTO production_forecast_snapshots VALUES (?,?,?,?,?)')
    .run(record.id,record.batch_id,record.item_id,record.revision,JSON.stringify(record));
  latest.forEach(persist);
  const labor={choices:async()=>({batches:latest.map(record=>({id:record.batch_id,item_id:1,label:record.batch.label,date:record.batch.date,units:String(record.batch.quantity)}))}),
    batchActual:async()=>({finalized:14400000})};
  const snapshots={latestFor:async()=>latest,batchById:async()=>({state:'same'}),history:async id=>({
    batch:{itemId:1,quantity:5000},snapshots:db.prepare('SELECT snapshot_json FROM production_forecast_snapshots WHERE batch_id=? ORDER BY revision DESC')
      .all(id).map(row=>JSON.parse(row.snapshot_json))})};
  const profiles={forecastPreview:async()=>main.estimate};
  const capacity=createCapacity({...dependencies,snapshots,labor,requirements:profiles,allocationGuard:input=>work.guard(input)});
  const work=createWork({...dependencies,capacity,snapshots,labor,requirements:profiles,evidence:{output:async()=>({groups:[]})}});
  await capacity.initialize();await work.initialize();
  const allocate=(index,workDate,hours,employeeId,extra={})=>capacity.allocation(req({
    batchId:batch,snapshotId:latest[0].id,requirementId:keys[index],workDate,hours,employeeId,...extra}));
  const review=(index,status,extra={})=>work.saveReview(batch,req({requirementId:keys[index],status,reason:'Reviewed fixture',revision:0,...extra}));
  const revise=()=>{
    const revision=structuredClone(main);revision.id=randomUUID();revision.revision=2;revision.estimate.rows[2].laborSeconds=54000;
    persist(revision);latest[0]=revision;return revision;
  };
  return {db,capacity,work,batch,old,ambiguous,keys,main,allocate,review,revise,calendar,before};
}

test('A, B, D, E, F, G: explicit downstream demand, movement, older work and revision preserve evidence',async t=>{
  const {work,capacity,db,batch,old,ambiguous,keys,main,allocate,review,revise,calendar,before}=await fixture(t);
  await allocate(0,monday,5,1);
  await allocate(1,tuesday,15,null);
  const first=await allocate(2,tuesday,8,1);
  await allocate(2,wednesday,6,2);
  let details=await work.details(batch);
  assert.equal(details.batch.requirements[2].unallocated,6);
  assert.equal(details.batch.requirements[2].allocated,14);
  const moved=await allocate(2,thursday,8,1,{allocationId:first.id,revision:1});
  assert.equal(moved.id,first.id);
  let report=await capacity.dashboard(monday,thursday);
  assert.deepEqual(report.days.map(row=>row.scheduledForecast),[5,15,6,8]);
  assert.equal(report.days[0].generated,null);
  await allocate(2,thursday,12,2);
  await capacity.allocation(req({allocationId:first.id,revision:2,cancelled:true,notes:'Fixture cancellation'}));
  const final=await allocate(2,thursday,8,1);
  const wed=(await capacity.allocationRows()).find(row=>row.work_date===wednesday);
  await capacity.allocation(req({allocationId:wed.allocation_id,revision:wed.revision,cancelled:true,notes:'Thursday replaces Wednesday'}));
  report=await capacity.dashboard(monday,thursday);
  assert.deepEqual(report.days.map(row=>row.scheduledForecast),[5,15,0,20]);
  assert.equal(report.days[0].unallocated,null);
  const board=await work.board();
  assert.ok(board.rows.some(row=>row.id===old));
  assert.ok((await work.board({scope:'historical'})).rows.some(row=>row.id===ambiguous));
  const original=(await work.details(old));
  assert.equal(original.actual.finalized,14400000);
  assert.equal(original.batch.requirements[0].forecast,10);
  assert.equal(original.batch.requirements[0].status,'ready');
  assert.equal((await work.overview(monday,thursday)).olderUnallocated,null);
  await allocate(2,thursday,6,1,{allocationId:final.id,revision:1});
  const revision=revise();
  details=await work.details(batch);
  assert.equal(details.history.at(-1).id,main.id);
  assert.equal(details.batch.requirements[2].potentialExcess,3);
  assert.equal(details.batch.requirements[2].unallocated,null);
  assert.equal(details.batch.requirements[2].needsReconciliation,true);
  await allocate(2,thursday,6,1,{allocationId:final.id,revision:2});
  const other=(await capacity.allocationRows()).find(row=>row.requirement_id===keys[2] && row.employee_id===2);
  await allocate(2,thursday,12,2,{allocationId:other.allocation_id,revision:other.revision});
  assert.equal((await work.details(batch)).batch.requirements[2].excess,3);
  assert.equal((await capacity.allocationRows()).find(row=>row.allocation_id===final.id).snapshot_id,revision.id);
  await review(2,'partial');
  assert.equal((await work.details(batch)).batch.requirements[2].status,'partial');
  assert.equal((await work.schedule(thursday,2,true)).length,1);
  assert.equal((await work.schedule(thursday,2,true))[0].employee,'Sam');
  assert.equal(JSON.stringify(calendar),before);
  assert.equal(db.prepare('SELECT quantity FROM time_logs').get().quantity,5000);
});

test('C: capacity-aware preview replaces old hours; dependencies and closure require explicit review',async t=>{
  const {db,capacity,work,batch,keys,main,allocate,review}=await fixture(t);
  const interval=(start,end)=>({start,end});
  const pattern=Array.from({length:7},(_,index)=>index===2?{shifts:[interval('00:00','21:00')]}:{});
  const input={employeeIds:[1,2],kind:'weekly',date:monday,payload:pattern};
  const plan=await capacity.setup(input);
  await capacity.saveAvailability(req({...input,token:plan.token,confirmed:true}));
  await allocate(0,tuesday,5,2);
  await allocate(1,tuesday,15,1);
  await allocate(2,tuesday,15,2);
  const payload={batchId:batch,snapshotId:main.id,requirementId:keys[2],workDate:tuesday,hours:10,employeeId:null};
  const preview=await work.allocationPreview(payload);
  assert.equal(preview.before.available,42);
  assert.equal(preview.before.scheduled,35);
  assert.equal(preview.after.scheduled,45);
  assert.equal(preview.after.capacity.shortage,3);
  await review(2,'blocked',{dependencies:[{id:keys[0],waitHours:48}]});
  await assert.rejects(allocate(2,thursday,2,1),/prerequisite/);
  await review(0,'completed',{disposition:'keep',futureToken:require('node:crypto').createHash('sha256')
    .update(JSON.stringify((await capacity.allocationRows()).filter(row=>row.requirement_id===keys[0]).map(row=>[row.allocation_id,row.revision]).sort())).digest('hex')});
  await assert.rejects(allocate(2,tuesday,2,1),/waiting period/);
  await assert.rejects(review(2,'closed',{revision:1}),/Future allocations/);
  const selected=(await capacity.allocationRows()).filter(row=>row.requirement_id===keys[2]);
  const token=require('node:crypto').createHash('sha256').update(JSON.stringify(selected.map(row=>[row.allocation_id,row.revision]).sort())).digest('hex');
  const closure=req({requirementId:keys[2],status:'closed',reason:'No longer required',revision:1,futureToken:token,disposition:'cancel'});
  const [first,retry]=await Promise.all([work.saveReview(batch,closure),work.saveReview(batch,closure)]);
  assert.deepEqual(first,retry);
  assert.equal((await capacity.allocationRows()).some(row=>row.requirement_id===keys[2]),false);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM production_capacity_allocations WHERE cancelled=1').get().n,1);
  await assert.rejects(allocate(2,thursday,2,1),/Reopen/);
});

test('H: grouped output remains independent of the per-piece labor quantity',()=>{
  const basis=unit=>({unit,confirmed:true});
  const rule=(method,factor)=>({method,factor,rounding:'exact',confirmed:true});
  for(const [factor,seconds] of [[5,4],[20,8]]) {
    const result=estimateRequirement({batchBasis:basis('piece')},{handledPieceLabor:true,taskBasis:basis('piece'),timingBasis:basis('piece'),
      scheduleConversion:rule('unit',1),outputBasis:basis('package'),outputSource:'handled',outputConversion:rule('group',factor),
      labor:{method:'quantity'},approval:{source:'exact',basis:'piece',mode:'seconds-per-unit',seconds}},
    5000);
    assert.equal(result.laborQuantity,5000);
    assert.equal(result.finishedOutputQuantity,5000/factor);
    assert.equal(result.laborSeconds,5000*seconds);
  }
});

test('reviewed checklist links confirm only one requirement, preserve timestamps and support manual progress corrections',async t=>{
  const {work,batch,keys,calendar,db,review}=await fixture(t);
  const model=calendar[0].tasks.batchHijnx[0];
  model.checklist={cooking:true};
  let detail=await work.details(batch);
  assert.equal(detail.batch.requirements[0].completion,null);
  await review(0,'ready',{checklistKey:'cooking'});
  detail=await work.details(batch);
  assert.equal(detail.batch.requirements[0].status,'completed');
  assert.equal(detail.batch.requirements[0].completion.completedAt,null);
  assert.equal(detail.batch.requirements[1].status,'ready');
  await assert.rejects(review(1,'ready',{checklistKey:'cooking'}),/already explicitly assigned/);
  await work.observeChecklist({tasks:{batchHijnx:[{batch_id:batch,item:'Main',checklist:{cooking:false}}]}},
    {tasks:calendar[0].tasks,revision:'revised'});
  detail=await work.details(batch);
  assert.equal(detail.batch.requirements[0].completion.completedAt,'2026-12-07T13:00:00.000Z');
  assert.equal(detail.batch.requirements[0].completion.employeeId,null);
  await review(1,'partial',{progress:50});
  await review(1,'completed',{revision:1,employeeId:2,completedAt:'2026-12-07T12:55:00.000Z'});
  detail=await work.details(batch);
  assert.equal(detail.batch.requirements[1].progress,100);
  assert.equal(detail.batch.requirements[1].completion.employeeId,2);
  assert.ok(detail.reviews.some(row=>row.requirementId===keys[1] && row.progress===50));
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM production_checklist_observations').get().n,1);
  const beforeCorrection=structuredClone(calendar[0].tasks);
  updateBatchChecklist(calendar[0].tasks,{batch_id:batch,key:'cooking',completed:false});
  await work.observeChecklist({tasks:beforeCorrection},{tasks:calendar[0].tasks,revision:'employee-correction'});
  detail=await work.details(batch);
  assert.equal(detail.batch.requirements[0].completion,null);
  assert.equal(detail.batch.requirements[1].completion.employeeId,2);
  assert.deepEqual(db.prepare('SELECT checked,calendar_revision FROM production_checklist_observations ORDER BY id')
    .all().map(row=>[row.checked,row.calendar_revision]),[[1,'revised'],[0,'employee-correction']]);
});

test('hypothetical downstream dates change only the preview and workboard edits preserve the old date comparison',async t=>{
  const {work,capacity,batch,keys,main,allocate,db}=await fixture(t);
  const existing=await allocate(2,tuesday,8,null);
  const moved=await work.allocationPreview({batchId:batch,snapshotId:main.id,requirementId:keys[2],workDate:thursday,
    hours:8,allocationId:existing.id,revision:1});
  assert.equal(moved.originAfter.scheduled,0);
  assert.equal(moved.after.scheduled,8);
  const scenario=await capacity.dashboard(monday,thursday,{date:monday,cook:{versionId:'example'},downstream:[
    {date:thursday,requirementId:keys[2],hours:4}
  ]});
  assert.equal(scenario.days[0].generated,40);
  assert.equal(scenario.days[3].scheduled,4);
  assert.equal(scenario.days[1].scheduled,8);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM production_capacity_allocations').get().n,1);
});

test('employee approximate progress is permission-limited, revision checked and idempotent',async t=>{
  const {work,batch,keys,db,review}=await fixture(t);
  const request={requirementId:keys[1],requestId:randomUUID(),employeeId:1,revision:0,progress:25};
  const [first,replay]=await Promise.all([work.saveEmployeeProgress(batch,request),work.saveEmployeeProgress(batch,request)]);
  assert.equal(first.rows[1].progress,25);
  assert.equal(replay.rows[1].revision,1);
  await assert.rejects(work.saveEmployeeProgress(batch,{...request,progress:75}),/already been used/);
  await assert.rejects(work.saveEmployeeProgress(batch,{...request,requestId:randomUUID(),progress:50}),/progress changed/);
  const model=await work.details(batch);
  assert.equal(model.batch.requirements[1].review.employeeId,1);
  assert.equal(model.batch.requirements[1].review.progressSource,'employee_report');
  await review(1,'closed',{revision:1});
  await assert.rejects(work.saveEmployeeProgress(batch,{...request,requestId:randomUUID(),revision:2,progress:100}),/review reopening/);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM production_work_reviews').get().count,2);
});

test('operations summary separates earlier open work from uncertain history and returns confirmed versus expected progress', async t => {
  const { work, db, batch, main, review } = await fixture(t);
  main.reviewNeeded = false;
  db.prepare("UPDATE production_forecast_snapshots SET snapshot_json=? WHERE id=?").run(JSON.stringify(main), main.id);
  await review(0, 'completed');
  const before = db.prepare('SELECT total_changes() AS n').get().n;
  const overview = await work.operationsSummary(monday);
  assert.equal(overview.scheduledCount, 1);
  assert.equal(overview.cooks[0].id, batch);
  assert.equal(overview.cooks[0].forecast, 'transition required');
  assert.equal(overview.cooks[0].confirmed.count, 1);
  assert.equal(overview.cooks[0].expectedFraction, null);
  assert.equal(overview.outstanding.confirmedBatches, 1);
  assert.equal(overview.outstanding.historicalUncertain, 1);
  assert.equal(overview.outstanding.withUnscheduledWork, 0);
  assert.equal((await work.operationsSummary(tuesday)).scheduledCount, 0);
  assert.equal(db.prepare('SELECT total_changes() AS n').get().n, before);
});
