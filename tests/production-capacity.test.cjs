const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const create = require('../server/production-capacity');
const { compare,legacyAllocations } = create;
const { sourcesFor,weekly,exception,instant } = require('../server/production-availability');
const monday='2026-12-07';
const period=(start,end)=>({start,end});
const shift=()=>({shifts:[period('08:00','16:00')],breaks:[period('12:00','12:30')]});
const pattern=value=>Array.from({length:7},(_,index)=>index===1?value:{});
const request=body=>({...body,requestId:randomUUID()});

test('examples A, B, C and E preserve full precision, overlapping deductions and unknown capacity',()=>{
  const employees=Array.from({length:6},()=>sourcesFor(monday,()=>weekly(pattern({
    ...shift(),commitments:[period('09:00','09:30')]
  })),()=>null));
  const sum=key=>employees.reduce((total,row)=>total+row[key],0);
  assert.equal(sum('gross'),48);
  assert.equal(sum('breaks'),3);
  assert.equal(sum('net'),42);
  assert.deepEqual(compare(42,51.5,true,true),{complete:true,shortage:9.5,unused:0,balance:-9.5});
  assert.equal(compare(42,35,true,false).unused,null);
  const overlapping=sourcesFor(monday,()=>weekly(pattern({...shift(),commitments:[period('11:30','13:30')]})),()=>null);
  assert.equal(overlapping.net,6);
  assert.equal(overlapping.breaks,.5);
  assert.equal(overlapping.commitments,1.5);
});

test('effective availability handles overnight, DST, overlaps, daily adjustments, and explicit zero',()=>{
  const spring=weekly(Array.from({length:7},(_,index)=>index===6?{shifts:[period('22:00','30:00')],breaks:[period('25:00','25:30')]}:{}));
  const overnight=sourcesFor('2026-03-08',()=>spring,()=>null);
  assert.equal(overnight.gross,5);
  assert.equal(overnight.net,4.5);
  assert.equal(instant('2026-11-01','02:00')-instant('2026-11-01','01:00'),7200000);
  assert.throws(()=>instant('2026-03-08','02:30'),/nonexistent/);
  assert.equal(sourcesFor(monday,()=>null,()=>null).net,null);
  assert.equal(sourcesFor(monday,()=>weekly(pattern({})),()=>null).net,0);
  assert.equal(sourcesFor(monday,()=>weekly(pattern(shift())),day=>day===monday?exception({mode:'off'}):null).net,0);
  const adjusted=sourcesFor(monday,()=>weekly(pattern(shift())),day=>day===monday?exception({
    mode:'adjust',shifts:[period('17:00','19:00')],absences:[period('14:00','16:00')]
  }):null);
  assert.equal(adjusted.net,7.5);
  const overlap=sourcesFor(monday,()=>weekly(pattern(shift())),day=>day===monday?exception({
    mode:'adjust',shifts:[period('15:00','19:00')]
  }):null);
  assert.equal(overlap.net,null);
  assert.match(overlap.warnings.join(),/Overlapping/);
});

async function fixture(t) {
  const db=new DatabaseSync(':memory:'); t.after(()=>db.close());
  db.exec(`CREATE TABLE employee_choices(id INTEGER PRIMARY KEY,name TEXT,active INTEGER);
    INSERT INTO employee_choices VALUES(1,'Alex',1),(2,'Sam',1);
    CREATE TABLE employee_name_aliases(name TEXT,employee_id INTEGER);
    INSERT INTO employee_name_aliases VALUES('Old Alex',1);
    CREATE TABLE production_forecast_snapshots(id TEXT PRIMARY KEY,batch_id TEXT,revision INTEGER,snapshot_json TEXT);
    CREATE TABLE time_logs(id INTEGER,quantity INTEGER); INSERT INTO time_logs VALUES(1,5000);`);
  const batch=randomUUID(), requirement=randomUUID(), snapshot=randomUUID(), task=randomUUID();
  const estimate={knownLaborSeconds:144000,totalLaborSeconds:144000,rows:[{id:requirement,name:'Cook',phase:'Cooking',laborSeconds:144000}]};
  const saved={id:snapshot,batch_id:batch,item_id:1,profile_version_id:'fixture',batch:{state:'same',quantity:5000},estimate};
  db.prepare('INSERT INTO production_forecast_snapshots VALUES(?,?,?,?)').run(snapshot,batch,1,JSON.stringify(saved));
  const scheduled={id:batch,item_id:1,label:'Pilot',date:monday,units:'5000',processPlan:{profileVersionId:'fixture'}};
  const calendar=[{schedule_date:monday,tasks:{batchHijnx:[{batch_id:batch,item:'Pilot'}],tasks:[],processingTasks:[]}}];
  let pending=Promise.resolve();
  const service=create({
    allSql:async(sql,args=[])=>db.prepare(sql).all(...args),getSql:async(sql,args=[])=>db.prepare(sql).get(...args),
    runSql:async(sql,args=[])=>db.prepare(sql).run(...args),
    withTransaction(fn) {
      const operation=pending.then(async()=>{
        db.exec('BEGIN IMMEDIATE');
        try{const result=await fn(db);db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}
      });pending=operation.catch(()=>{});return operation;
    },
    calendarRows:async()=>calendar,parseCalendar:value=>value,
    snapshots:{batchById:async id=>id===batch?{state:'same'}:null,latestFor:async()=>[saved]},
    labor:{choices:async()=>({batches:[scheduled]})},
    requirements:{forecastPreview:async()=>estimate},requireAdmin:(req,res)=>req.admin || (res.status(403).json({}),false)
  });
  await service.initialize();
  return {service,db,batch,requirement,snapshot,task,calendar,scheduled,estimate};
}

test('duration breaks calculate working hours without inventing times or double-counting unknown overlap',()=>{
  const normal=weekly(pattern({shifts:[period('08:00','16:30')],breakMinutes:30}));
  const regular=sourcesFor(monday,()=>normal,()=>null);
  assert.deepEqual([regular.gross,regular.breaks,regular.net],[8.5,.5,8]);
  const absent=sourcesFor(monday,()=>normal,()=>exception({mode:'inherit',employeeAbsent:true,absenceReason:'Test'}));
  assert.deepEqual([absent.gross,absent.scheduledWorking,absent.absences,absent.net],[8.5,8,8,0]);
  const overlapping=weekly(pattern({shifts:[period('08:00','16:30')],breakMinutes:30,commitments:[period('12:00','13:00')]}));
  assert.equal(sourcesFor(monday,()=>overlapping,()=>null).net,null);
  const overnight=weekly(pattern({shifts:[period('22:00','28:00')],breakMinutes:10}));
  assert.equal(sourcesFor(monday,()=>overnight,()=>null).net,null);
  assert.equal(sourcesFor('2026-12-08',()=>overnight,()=>null).net,null);
  const offQuarter=weekly(pattern({shifts:[period('08:07','16:42')],breaks:[period('12:03','12:18')]}));
  assert.equal(sourcesFor(monday,()=>offQuarter,()=>null).net,8+1/3);
});

test('Vault designations preserve scheduled hours and deduct only remaining available labor in both locations',()=>{
  for(const location of ['IL','NY']){
    const work={shifts:[period('08:00','16:30')],breakMinutes:30};
    const view=(vault,extra=null,facility=null)=>sourcesFor(monday,()=>weekly(pattern({...work,vault})),()=>extra,facility,location);
    const figures=row=>[row.gross,row.scheduledWorking,row.vaultHours,row.otherUnavailableHours,row.net];
    assert.deepEqual(figures(view({mode:'all'})),[8.5,8,8,.5,0]);
    assert.deepEqual(figures(view({mode:'half'})),[8.5,8,4,.5,4]);
    assert.deepEqual(figures(view({mode:'custom',hours:2.25})),[8.5,8,2.25,.5,5.75]);
    assert.deepEqual(figures(view({mode:'all'},exception({mode:'inherit',driving:{mode:'half'}}))),[8.5,8,4,4.5,0]);
    assert.deepEqual(figures(view({mode:'half'},exception({mode:'inherit',employeeAbsent:true}))),[8.5,8,0,8.5,0]);
    assert.deepEqual(figures(view({mode:'all'},exception({mode:'inherit',halfDayAbsence:'first'}))),[8.5,8,4,4.5,0]);
    assert.deepEqual(figures(view({mode:'all'},null,{mode:'fixed',start:'08:00',end:'12:00'})),[4,3.5,3.5,.5,0]);
    assert.deepEqual(figures(view({mode:'all'},null,{mode:'closed'})),[0,0,0,0,0]);
    assert.deepEqual(figures(view({mode:'all'},exception({mode:'inherit',vault:null}))),[8.5,8,0,.5,8]);
    const timed=weekly(pattern({shifts:[period('08:00','16:00')],breaks:[period('12:00','12:30')],commitments:[period('11:30','13:30')],vault:{mode:'all'}}));
    assert.deepEqual(figures(sourcesFor(monday,()=>timed,()=>null,null,location)),[8,7.5,6,2,0]);
    const night=weekly(pattern({shifts:[period('20:00','28:00')],vault:{mode:'custom',hours:4}}));
    const portions=[monday,'2026-12-08'].map(day=>sourcesFor(day,()=>night,()=>null,null,location));
    assert.deepEqual(portions.map(row=>[row.gross,row.vaultHours,row.net]),[[4,2,2],[4,2,2]]);
    assert.throws(()=>weekly(pattern({...work,vault:{mode:'custom',hours:1.17}})),/15-minute/);
  }
});
async function set(service,body) {
  const preview=await service.setup(body);
  return service.saveAvailability(request({...body,token:preview.token,confirmed:true}));
}

test('Vault edits are versioned and preserve absence, driving, recurring schedules and central capacity',async t=>{
  const {service,db}=await fixture(t);
  const schedule=pattern({...shift(),vault:{mode:'half'}});
  await set(service,{employeeIds:[1,2],kind:'weekly',date:monday,payload:schedule});
  let day=(await service.dashboard(monday,monday)).days[0];
  assert.deepEqual([day.gross,day.vault,day.otherUnavailable,day.available],[16,7.5,1,7.5]);
  await set(service,{employeeIds:[1],kind:'staffing',date:monday,status:'driving',driving:{mode:'half'}});
  await set(service,{employeeIds:[1],kind:'calendar',date:monday,action:'vault',vault:{mode:'custom',hours:2}});
  let person=(await service.availability(monday,monday)).dates[0].employees[0];
  assert.deepEqual([person.drivingHours,person.vaultHours,person.net],[3.75,2,1.75]);
  await set(service,{employeeIds:[1],kind:'calendar',date:monday,action:'vault',vault:null});
  person=(await service.availability(monday,monday)).dates[0].employees[0];
  assert.deepEqual([person.drivingHours,person.vaultHours,person.net],[3.75,0,3.75]);
  await set(service,{employeeIds:[1],kind:'calendar',date:monday,action:'vault',vaultInherit:true});
  person=(await service.availability(monday,monday)).dates[0].employees[0];
  assert.deepEqual([person.drivingHours,person.vaultHours,person.net],[3.75,3.75,0]);
  await set(service,{employeeIds:[1],kind:'staffing',date:monday,status:'absent'});
  await set(service,{employeeIds:[1],kind:'calendar',date:monday,action:'vault',vault:{mode:'all'}});
  person=(await service.availability(monday,monday)).dates[0].employees[0];
  assert.equal(person.employeeAbsent,true);assert.equal(person.vaultHours,0);assert.equal(person.net,0);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM production_availability_events WHERE kind='weekly'").get().n,2);
  day=(await service.dashboard(monday,monday)).days[0];
  assert.deepEqual([day.gross,day.vault,day.otherUnavailable,day.available],[16,3.75,8.5,3.75]);
});

test('future absence ranges preserve recurring shifts and existing date exceptions when removed',async t=>{
  const {service,db}=await fixture(t);
  const days=Array.from({length:7},()=>({shifts:[period('08:00','16:30')],breakMinutes:30}));
  const future='2026-12-15', through='2026-12-16';
  await set(service,{employeeIds:[1],kind:'weekly',date:monday,payload:days});
  await set(service,{employeeIds:[1],kind:'exception',date:future,payload:{mode:'adjust',absences:[]},notes:'existing note'});
  await set(service,{employeeIds:[1],kind:'absence',date:future,through,employeeAbsent:true,absenceReason:'Training'});
  let current=await service.availability(future,through);
  assert.deepEqual(current.dates.map(row=>row.employees[0].net),[0,0]);
  assert.deepEqual(current.dates.map(row=>row.employees[0].absences),[8,8]);
  assert.equal(current.events.find(row=>row.effective_date===future).payload.absenceReason,'Training');
  await set(service,{employeeIds:[1],kind:'absence',date:future,through,employeeAbsent:false});
  current=await service.availability(future,through);
  assert.deepEqual(current.dates.map(row=>row.employees[0].net),[8,8]);
  assert.equal(current.events.find(row=>row.effective_date===future).notes,'existing note');
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM production_availability_events WHERE kind='weekly'").get().n,1);
  assert.equal(db.prepare("SELECT COUNT(*) AS n FROM time_logs").get().n,1);
});

test('versioned schedules, bulk confirmation, individual changes, rename, retirement and stale retries',async t=>{
  const {service,db}=await fixture(t);
  const first={employeeIds:[1,2],kind:'weekly',date:monday,payload:pattern(shift())};
  const reviewed=await service.setup(first);
  const save=request({...first,confirmed:true,token:reviewed.token});
  assert.deepEqual(await service.saveAvailability(save),await service.saveAvailability(save));
  await assert.rejects(service.saveAvailability(request({...save})),{status:409});
  await set(service,{employeeIds:[1],kind:'weekly',date:'2026-12-14',payload:pattern({shifts:[period('08:00','14:00')]})});
  await set(service,{employeeIds:[2],kind:'exception',date:monday,payload:{mode:'off'}});
  db.prepare("UPDATE employee_choices SET name='Alex Renamed',active=0 WHERE id=1").run();
  const result=await service.availability(monday,'2026-12-14',true);
  assert.equal(result.dates[0].employees.find(row=>row.id===1).net,7.5);
  assert.equal(result.dates[0].employees.find(row=>row.id===2).net,0);
  assert.equal(result.dates[7].employees.find(row=>row.id===1).net,6);
  assert.equal(result.dates[7].employees.find(row=>row.id===1).name,'Alex Renamed');
  assert.equal(result.dates[7].employees.find(row=>row.id===2).net,7.5);
});

test('example D, multiple work dates, legacy reconciliation, actual records untouched and hypothetical read-only',async t=>{
  const {service,db,batch,requirement,snapshot,task,calendar,scheduled}=await fixture(t);
  await set(service,{employeeIds:[1,2],kind:'weekly',date:monday,payload:pattern(shift())});
  const work={batchId:batch,requirementId:requirement,snapshotId:snapshot,workDate:monday,hours:5};
  const first=request(work);
  const [original,replay]=await Promise.all([service.allocation(first),service.allocation(first)]);
  assert.deepEqual(original,replay);
  let report=await service.dashboard(monday,'2026-12-08');
  assert.equal(report.days[0].scheduled,5);
  assert.equal(report.days[0].generated,40);
  assert.equal(report.days[0].unallocated,35);
  assert.equal(report.days[0].capacity.unused,null);
  assert.equal(report.days[0].unassigned,5);
  assert.equal(report.weekly.unallocated,35);
  await assert.rejects(service.allocation(request(work)),{status:409});
  calendar[0].tasks.processingTasks.push({text:'Explicit task',autoGenerated:true,generatedTaskPlanned:true,taskId:task,batch_task_id:task,batch_id:batch,
    scheduleDate:monday,days:1,totalHours:5,assignments:[{dayIndex:0,employee:'Old Alex',hours:5}]});
  report=await service.dashboard(monday,monday);
  assert.equal(report.days[0].scheduledLegacy,5);
  assert.equal(report.days[0].scheduled,5);
  assert.match(report.days[0].warnings.join(),/duplicate/);
  const edit=request({...work,allocationId:original.id,revision:1,employeeId:1,legacyTaskId:task});
  await service.allocation(edit);
  await assert.rejects(service.allocation(request({...edit})),{status:409});
  await service.allocation(request({...work,workDate:'2026-12-08',hours:35}));
  await service.allocation(request({...work,workDate:'2026-12-08',hours:2,employeeId:2}));
  report=await service.dashboard(monday,'2026-12-08');
  assert.equal(report.days[0].scheduled,5);
  assert.equal(report.days[0].unallocated,0);
  assert.equal(report.days[1].scheduled,37);
  assert.equal(report.days[1].workers.find(row=>row.id===2).overAllocated,true);
  assert.match(report.days[1].warnings.join(),/exceed/);
  const count=db.prepare('SELECT COUNT(*) AS n FROM production_capacity_requests').get().n;
  const hypothetical=await service.dashboard(monday,monday,{date:monday,staffMode:'adjust',employeeId:1,
    intervals:{commitments:[period('09:00','10:00')]},cook:{versionId:'fixture'},scheduledCookHours:3});
  assert.equal(hypothetical.days[0].available,14);
  assert.equal(hypothetical.days[0].generated,80);
  assert.equal(hypothetical.days[0].scheduled,8);
  assert.equal(hypothetical.days[0].unallocated,37);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM production_capacity_requests').get().n,count);
  assert.equal(db.prepare('SELECT quantity FROM time_logs').get().quantity,5000);
  scheduled.units='5600';
  assert.match((await service.dashboard(monday,monday)).days[0].warnings.join(),/stale/);
  const routes=[];
  service.register({get:(path,fn)=>routes.push(fn),post:(path,fn)=>routes.push(fn)});
  for(const route of routes) {
    const response={status(code){this.code=code;return this;},json(){}};
    await route({admin:false},response);
    assert.equal(response.code,403);
  }
});

test('standalone legacy work keeps its dates and leaves undated multi-day hours unresolved',()=>{
  const rows=[{schedule_date:monday,tasks:{tasks:[
    {text:'Standalone',totalHours:3,days:1,assignments:[{dayIndex:0,employee:'Unique',hours:2}]},
    {text:'Multi-day',totalHours:4,days:2}
  ]}}];
  const result=legacyAllocations(rows,value=>value,monday,'2026-12-08',name=>name==='Unique'?1:null);
  assert.equal(result[0].hours,3);
  assert.equal(result[0].assignments[0].employeeId,1);
  assert.equal(result[1].unresolved,true);
});

test('overview capacity distinguishes configured shortage, unknown availability and partial forecast demand', async t => {
  const { service, batch, requirement, snapshot, estimate } = await fixture(t);
  let [day] = (await service.dashboard(monday, monday)).days;
  assert.equal(day.available, null);
  assert.equal(day.capacity.shortage, null);

  await set(service, { employeeIds:[1,2], kind:'weekly', date:monday, payload:pattern(shift()) });
  await service.allocation(request({ batchId:batch, snapshotId:snapshot, requirementId:requirement, workDate:monday, hours:40 }));
  [day] = (await service.dashboard(monday, monday)).days;
  assert.equal(day.available, 15);
  assert.equal(day.generated, 40);
  assert.equal(day.creditedForecast, 40);
  assert.deepEqual(day.capacity, {complete:true, shortage:25, unused:0, balance:-25});

  estimate.totalLaborSeconds = null;
  [day] = (await service.dashboard(monday, monday)).days;
  assert.equal(day.scheduled, 40);
  assert.equal(day.demandComplete, false);
  assert.deepEqual(day.capacity, {complete:false, shortage:25, unused:null, balance:null});
});

test('daily staffing deductions use actual scheduled shift length and preserve existing notes and labor',async t=>{
  const {service,db}=await fixture(t);
  const weekly={employeeIds:[1],kind:'weekly',date:monday,payload:pattern({shifts:[period('08:00','16:30')],breakMinutes:30})};
  await set(service,weekly);
  await set(service,{employeeIds:[1],kind:'exception',date:monday,payload:{mode:'adjust'},notes:'Existing'});
  const body={employeeIds:[1],kind:'staffing',date:monday,status:'driving'};
  const get=async()=>(await service.availability(monday,monday)).dates[0].employees[0];
  for(const [driving,expected] of [[{mode:'all'},0],[{mode:'half'},4],[{mode:'custom',hours:2.5},5.5]]) {
    await set(service,{...body,driving});
    const day=await get();
    assert.equal(day.net,expected);
    assert.equal(day.scheduledWorking,8);
    assert.equal(day.absences,0);
    assert.equal(day.drivingHours,8-expected);
  }
  await assert.rejects(set(service,{...body,driving:{mode:'custom',hours:8.25}}));
  await set(service,{...body,status:'absent',absenceReason:'Fixture absence'});
  assert.equal((await get()).absences,8);
  assert.equal((await get()).drivingHours,0);
  await set(service,{...body,status:'working'});
  assert.equal((await get()).net,8);
  const availability=await service.availability(monday,monday);
  assert.equal(availability.events.find(row=>row.kind==='exception').notes,'Existing');
  assert.equal(db.prepare('SELECT quantity FROM time_logs').get().quantity,5000);
  const six=sourcesFor(monday,()=>pattern({shifts:[period('08:00','14:00')]}),
    ()=>exception({mode:'inherit',driving:{mode:'half'}}));
  assert.equal(six.net,3);
  const conflict=sourcesFor(monday,()=>pattern({shifts:[period('08:00','14:00')],commitments:[period('10:00','11:00')]}),
    ()=>exception({mode:'inherit',driving:{mode:'half'}}));
  assert.equal(conflict.net,null);
});

test('facility windows intersect shifts and retain half net hours with breaks, off days and staffing designations',()=>{
  const calc=(value,facility,extra=null,location='IL')=>sourcesFor(monday,()=>weekly(pattern(value)),()=>extra,facility,location);
  const fixed={mode:'fixed',start:'07:00',end:'11:00'};
  assert.equal(calc({shifts:[period('07:00','15:00')]},fixed).net,4);
  assert.equal(calc({shifts:[period('09:00','17:00')]},fixed).net,2);
  assert.equal(calc({shifts:[period('12:00','20:00')]},fixed).net,0);
  assert.equal(calc({},fixed).net,0);
  assert.equal(calc(shift(),{mode:'closed'}).net,0);
  assert.equal(sourcesFor(monday,()=>null,()=>null,{mode:'closed'}).net,0);
  const split={shifts:[period('07:00','11:00'),period('12:00','16:30')],breaks:[period('08:00','08:30')]};
  const half=calc(split,{mode:'half'});assert.equal(half.net,4);assert.equal(half.breaks,.5);
  assert.equal(calc({shifts:[period('08:00','16:30')],breakMinutes:30},{mode:'half'}).net,4);
  assert.equal(calc(shift(),fixed,exception({mode:'inherit',employeeAbsent:true})).net,0);
  assert.equal(calc(shift(),fixed,exception({mode:'inherit',driving:{mode:'custom',hours:5}})).net,0);
  assert.equal(calc(shift(),fixed,exception({mode:'replace',shifts:[period('09:00','10:00')]})).net,1);
  assert.equal(instant(monday,'07:00','IL')-instant(monday,'07:00','NY'),3600000);
  assert.throws(()=>instant('2026-03-08','02:15','NY'),/nonexistent/);
});

test('facility overrides are reviewed, versioned, conflict-safe and preserve recurring data and forecasts',async t=>{
  const {service,db}=await fixture(t);
  await set(service,{employeeIds:[1,2],kind:'weekly',date:monday,payload:pattern(shift())});
  const original=db.prepare('SELECT * FROM production_availability_events').all(),forecast=db.prepare('SELECT * FROM production_forecast_snapshots').all();
  const save=async body=>{const preview=await service.facilityPreview(body);return service.saveFacility(request({...body,token:preview.token,confirmed:true}));};
  const closed={from:monday,to:'2026-12-08',mode:'closed',reason:'Holiday'};
  const preview=await service.facilityPreview(closed);assert.equal(preview.preview.length,2);assert.equal(preview.preview[0].employees[0].net,0);
  const first=await save(closed);
  const dashboard=await service.dashboard(monday,monday);assert.equal(dashboard.days[0].available,0);assert.match(dashboard.days[0].warnings.join(),/facility closure/);
  assert.equal((await service.availability(monday,monday)).dates[0].employees[0].net,0);
  await assert.rejects(service.facilityPreview({...closed,mode:'half'}),/overlap/);
  const edited=await save({overrideId:first.id,revision:1,from:monday,to:monday,mode:'custom',start:'09:00',end:'11:00'});
  assert.equal((await service.dashboard(monday,monday)).days[0].available,4);
  await assert.rejects(service.facilityPreview({...closed,overrideId:first.id,revision:1}),/changed/);
  await save({overrideId:first.id,revision:edited.revision,deleted:true});
  assert.equal((await service.dashboard(monday,monday)).days[0].available,15);
  assert.equal((await service.facilityRows()).length,0);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM production_facility_override_events').get().n,3);
  assert.deepEqual(db.prepare('SELECT * FROM production_availability_events').all(),original);
  assert.deepEqual(db.prepare('SELECT * FROM production_forecast_snapshots').all(),forecast);
  assert.equal(db.prepare('SELECT quantity FROM time_logs').get().quantity,5000);
});

test('borrowed forecast labor remains separate from reduced facility capacity',async t=>{
  const {service,estimate,db}=await fixture(t);
  await set(service,{employeeIds:[1,2],kind:'weekly',date:monday,payload:pattern(shift())});
  const body={from:monday,to:monday,mode:'fixed',start:'08:00',end:'12:00'};
  const preview=await service.facilityPreview(body);await service.saveFacility(request({...body,token:preview.token,confirmed:true}));
  const {createPlanningRates}=require('../server/production-planning-rates');
  const {estimateBatch}=require('../server/production-forecast');
  const {key}=require('../server/production-rate-catalog');
  const id=randomUUID(),profileId=randomUUID(),basis={unit:'piece',confirmed:true},conversion={method:'unit',factor:1,rounding:'exact',confirmed:true};
  const identity={productKey:'product',taskKey:'task',processScope:'scope',basis:'per-unit',unit:'piece',batchSize:{quantity:5000,unit:'piece'}};
  const version={id:profileId,item_id:17,version:1,config:{batchBasis:basis,batchQuantity:5000},requirements:[{id,name:'Pack',phase:'Packaging',designation:'required',disposition:'included',taskBasis:basis,timingBasis:basis,outputBasis:basis,scheduleConversion:conversion,outputConversion:conversion,labor:{method:'quantity'}}]};
  const context={entries:[{localKey:key('IL','requirement',[17,id]),profileId,identity,effective:{source:'remote_manual_fallback',origin:'NY',value:7.2}}],cache:{fresh:true,retrievedAt:new Date().toISOString()}};
  const planning=createPlanningRates({location:'IL',review:{view:async()=>context}});
  const calculated=estimateBatch(planning.resolveVersion(version,context,5000),5000,[]);
  assert.equal(calculated.totalLaborSeconds,36000);assert.equal(calculated.rows[0].rateProvenance.label,'Borrowed from NY');
  Object.assign(estimate,calculated);
  const before=db.prepare('SELECT * FROM production_forecast_snapshots').all();
  const report=await service.dashboard(monday,monday,{date:monday,cook:{versionId:profileId},scheduledCookHours:10});
  assert.equal(report.days[0].available,8);assert.equal(report.days[0].scheduled,10);assert.equal(report.days[0].capacity.shortage,2);
  assert.match(report.days[0].warnings.join(),/facility-adjusted capacity/);
  assert.deepEqual(db.prepare('SELECT * FROM production_forecast_snapshots').all(),before);
});

test('standardized calendar process dates contribute scheduled hours once and unscheduled processes do not acquire cook dates',async t=>{
  const {service,calendar,batch,task,requirement,snapshot,estimate}=await fixture(t);
  await set(service,{employeeIds:[1,2],kind:'weekly',date:monday,payload:pattern(shift())});
  estimate.rows[0].processKey='cooking';
  calendar[0].tasks.processingTasks.push({text:'Cooking',processKey:'cooking',requirementId:requirement,batch_id:batch,batch_task_id:task,autoGenerated:true,generatedTaskPlanned:true,scheduleDate:'',days:1,totalHours:4,assignments:[]});
  let report=await service.dashboard(monday,monday);assert.equal(report.days[0].scheduled,0);
  calendar[0].tasks.processingTasks[0].scheduleDate=monday;report=await service.dashboard(monday,monday);assert.equal(report.days[0].scheduled,4);assert.equal(report.days[0].processHours.cooking,4);
  await service.allocation(request({batchId:batch,snapshotId:snapshot,requirementId:requirement,workDate:monday,hours:4,legacyTaskId:task}));
  report=await service.dashboard(monday,monday);assert.equal(report.days[0].scheduled,4);assert.equal(report.days[0].processHours.cooking,4);
});

test('calendar adjustments preserve recurring schedules and facility authority',async t=>{
  const {service}=await fixture(t);
  const base={kind:'weekly',date:monday,employeeIds:[1],payload:pattern({shifts:[period('08:00','16:30')],breakMinutes:30})};
  await set(service,base);
  for(const location of ['IL','NY']) for(const availablePortion of ['first','second']){
    const result=sourcesFor(monday,()=>weekly(base.payload),()=>exception({mode:'inherit',halfDayAbsence:availablePortion}),{mode:'half'},location);
    assert.equal(result.net,2);
  }
  const edit={kind:'calendar',date:monday,employeeIds:[1]};
  await set(service,{...edit,action:'half',availablePortion:'second'});
  assert.equal((await service.availability(monday,monday)).dates[0].employees[0].net,4);
  await set(service,{...edit,action:'absent'});
  assert.equal((await service.availability(monday,monday)).dates[0].employees[0].net,0);
  await set(service,{...edit,action:'corrected',payload:{shifts:[period('08:00','11:00'),period('12:00','14:00')]}});
  assert.equal((await service.availability(monday,monday)).dates[0].employees[0].net,5);
  await set(service,{...edit,action:'restore'});
  assert.equal((await service.availability(monday,monday)).dates[0].employees[0].net,8);
});

test('facility task demand is added once alongside production and never deducted from availability',async t=>{
  const {service,db,batch,requirement,snapshot,calendar,estimate}=await fixture(t);
  estimate.knownLaborSeconds=32*3600;estimate.totalLaborSeconds=32*3600;estimate.rows[0].laborSeconds=32*3600;
  const row=db.prepare('SELECT snapshot_json FROM production_forecast_snapshots WHERE id=?').get(snapshot);
  const saved=JSON.parse(row.snapshot_json);saved.estimate.knownLaborSeconds=32*3600;saved.estimate.totalLaborSeconds=32*3600;saved.estimate.rows[0].laborSeconds=32*3600;
  db.prepare('UPDATE production_forecast_snapshots SET snapshot_json=? WHERE id=?').run(JSON.stringify(saved),snapshot);
  // Five workers with eight hours each, independent of facility assignments.
  for(let id=3;id<=5;id++)db.prepare('INSERT INTO employee_choices VALUES(?,?,1)').run(id,'Worker '+id);
  await set(service,{employeeIds:[1,2,3,4,5],kind:'weekly',date:monday,payload:pattern({shifts:[period('08:00','16:00')]})});
  await service.allocation(request({batchId:batch,snapshotId:snapshot,requirementId:requirement,workDate:monday,hours:32}));
  calendar[0].tasks.tasks.push({facilityTask:true,facilityTaskId:randomUUID(),text:'Facility cleaning',scheduleDate:monday,days:1,totalHours:5,assignments:[],facilityEmployeeId:1,facilityEmployee:'Alex'});
  const [day]=(await service.dashboard(monday,monday)).days;
  assert.equal(day.available,40);assert.equal(day.scheduledProduction,32);assert.equal(day.scheduledFacility,5);assert.equal(day.scheduled,37);assert.equal(day.capacity.balance,3);
  assert.equal(day.workers.find(person=>person.id===1).assigned,5);
  assert.equal(day.phases.Cooking,32);assert.equal(day.phases['Other or Unclassified'],0);
});

test('legacy scheduled batch retains booked labor but does not generate a prospective forecast',async t=>{
  const {service,batch,requirement,snapshot,scheduled}=await fixture(t);
  await set(service,{employeeIds:[1,2],kind:'weekly',date:monday,payload:pattern(shift())});
  await service.allocation(request({batchId:batch,snapshotId:snapshot,requirementId:requirement,workDate:monday,hours:5}));
  delete scheduled.processPlan;
  const [day]=(await service.dashboard(monday,monday)).days;
  assert.equal(day.scheduled,5);
  assert.equal(day.generated,null);
  assert.equal(day.unallocated,null);
  assert.equal(day.demandComplete,false);
  assert.match(day.warnings.join(' '),/standardized transition/);
});
