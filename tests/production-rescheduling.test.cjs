const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const create=require('../server/production-rescheduling');
const {revision}=require('../server/calendar-store');
const {addDay}=require('../server/production-availability');

const friday='2026-12-11',monday='2026-12-14',tuesday='2026-12-15',wednesday='2026-12-16';
const operatingDays=[1,2,3,4,5];

async function fixture(t,{partial=false,split=false}={}) {
  const primary=new DatabaseSync(':memory:');
  const calendar=split?new DatabaseSync(':memory:'):primary;
  t.after(()=>{if(split)calendar.close();primary.close();});
  for(const db of new Set([primary,calendar])) db.exec('CREATE TABLE schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT,updated_at TEXT)');
  primary.exec(`CREATE TABLE employee_choices(id INTEGER,name TEXT);
    INSERT INTO employee_choices VALUES(1,'Alex');
    CREATE TABLE allocations(allocation_id TEXT,batch_id TEXT,requirement_id TEXT,work_date TEXT,minutes INTEGER,
      employee_id INTEGER,revision INTEGER,cancelled INTEGER,legacy_task_id TEXT);
    CREATE TABLE evidence(kind TEXT,value TEXT);
    INSERT INTO evidence VALUES('forecast','approved revision 2'),('labor','2026-12-11T12:05:00Z');`);
  const id=randomUUID(), task=randomUUID();
  const cook={id:'cook',name:'Cook',phase:'Cooking',status:'outstanding'};
  const process={id:'process',name:'Process',phase:'Processing',status:partial?'partial':'outstanding',
    review:{dependencies:[{id:'done',waitHours:240},{id:'cook',waitHours:0}]}};
  const done={id:'done',name:'Done',phase:'Packaging',status:'completed',completion:{completedAt:friday+'T12:00:00Z'}};
  const pack={id:'pack',name:'Pack',phase:'Packaging',status:'outstanding',excess:2};
  const work=[cook,process,pack,done];
  const batch={batch_id:id,item:'Chunks',units:'5000',checklist:{Done:true},notes:'Retain'};
  const generated={batch_id:id,batch_task_id:task,sourceBatchKey:'hijnx:0:Chunks',scheduleDate:friday,
    generatedTaskPlanned:true,completedDates:[friday]};
  calendar.prepare('INSERT INTO schedule_days VALUES (?,?,NULL)').run(friday,JSON.stringify({batchHijnx:[batch],tasks:[generated]}));
  const runSql=async(sql,args=[],db=primary)=>db.prepare(sql).run(...args);
  const allSql=async(sql,args=[],db=primary)=>db.prepare(sql).all(...args);
  const getSql=async(sql,args=[],db=primary)=>db.prepare(sql).get(...args);
  const withTransaction=async(fn,db=primary)=>{
    db.exec('BEGIN');
    try {const result=await fn(db);db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  const insert=row=>runSql('INSERT INTO allocations VALUES (?,?,?,?,?,?,?,?,?)',row);
  for(const [req,day,hours,employee,legacy] of [
    [cook,friday,5,1,null],[process,monday,15,1,null],[pack,tuesday,20,null,null],[done,friday,2,null,task],
  ]) await insert([req.id,id,req.id,day,hours*60,employee,1,0,legacy]);
  const allocationRows=db=>allSql(`SELECT a.* FROM allocations a WHERE revision=(SELECT MAX(revision)
    FROM allocations r WHERE a.allocation_id=r.allocation_id) AND cancelled=0 ORDER BY allocation_id`,[],db);
  let failed=false;
  const capacity={allocationRows,appendReschedule:async(row,day,reason,at,db)=>{
    await runSql('INSERT INTO allocations VALUES (?,?,?,?,?,?,?,?,?)',[row.allocation_id,id,row.requirement_id,day||row.work_date,
      row.minutes,row.employee_id,row.revision+1,day?0:1,row.legacy_task_id],db);
    if(failed){failed=false;throw Error('Primary write interrupted');}
  },dashboard:async(start,end,unused,projected=[])=>{
    const effective=new Map((await allocationRows()).map(row=>[row.allocation_id,row]));
    for(const row of projected)effective.set(row.allocation_id,row);
    const days=[];
    for(let date=start;date<=end;date=addDay(date,1)){
      const rows=[...effective.values()].filter(row=>row.work_date===date);
      const scheduled=rows.reduce((sum,row)=>sum+row.minutes/60,0);
      days.push({date,scheduled,available:10,capacity:{shortage:Math.max(0,scheduled-10),complete:date!==tuesday},
        workers:[{id:1,name:'Alex',net:6,overAllocated:rows.some(row=>row.employee_id===1 && row.minutes>360)}]});
    }
    return {days};
  }};
  const read=day=>getSql('SELECT * FROM schedule_days WHERE schedule_date=?',[day],calendar);
  const service=create({allSql,getSql,runSql,withTransaction,calendarDb:calendar,primaryDb:primary,split,parseCalendar:value=>JSON.parse(value||'{}'),capacity,
    clock:()=>new Date(friday+'T13:00:00Z'),labor:{batchActual:async()=>({finalized:partial?7200000:0})},
    outstanding:{findBatch:async()=>({id,cookDate:(await allSql('SELECT * FROM schedule_days',[],calendar)).find(row=>
      JSON.parse(row.tasks).batchHijnx?.some(row=>row.batch_id===id)).schedule_date,itemId:1,approvedForecast:1,requirements:work})}});
  await service.initialize();
  const input={batch_id:id,sourceDate:friday,targetDate:monday,sourceRevision:revision(await read(friday)),targetRevision:'missing'};
  const apply=(body,plan)=>({...body,token:plan.token,requestId:randomUUID(),confirmed:true,reason:'Postponed'});
  return {service,input,apply,read,id,task,batch,generated,allocationRows,primary,failOnce:()=>{failed=true;}};
}

test('Friday cook preserves records while moving unfinished allocations once across working days',async t=>{
  const f=await fixture(t);
  const initial=await f.service.makePlan(f.input);
  assert.equal(initial.blocked,true);
  const body={...f.input,operatingDays};
  const plan=await f.service.makePlan(body);
  assert.deepEqual(plan.actions.map(row=>[row.name,row.proposed]),[['Cook',monday],['Pack',wednesday],['Process',tuesday]]);
  assert.deepEqual(plan.rows.map(row=>[row.day,row.before,row.after]),[[friday,7,2],[monday,15,5],[tuesday,20,15],[wednesday,0,20]]);
  assert.ok(plan.rows.find(row=>row.day===tuesday).employeeConflicts.includes('Alex'));
  for(const phrase of ['unfinished confirmed prerequisite','waiting-period','labor shortage','incomplete availability','above its latest forecast'])
    assert.ok(plan.warnings.some(warning=>warning.includes(phrase)),phrase);
  const evidence=f.primary.prepare('SELECT * FROM evidence').all();
  const input=f.apply(body,plan);
  assert.equal((await f.service.execute(input)).status,'done');
  assert.equal((await f.service.execute(input)).replayed,true);
  const moved=JSON.parse((await f.read(monday)).tasks);
  assert.deepEqual(moved.batchHijnx,[f.batch]);
  assert.equal(moved.tasks[0].batch_task_id,f.task);
  assert.deepEqual(moved.tasks[0].completedDates,[friday]);
  assert.equal(moved.tasks[0].scheduleDate,friday);
  assert.deepEqual(f.primary.prepare('SELECT * FROM evidence').all(),evidence);
  const [history]=await f.service.history(f.id);
  assert.deepEqual([history.source,history.target,history.option,history.reason],[friday,monday,'A','Postponed']);
  assert.equal(f.primary.prepare('SELECT COUNT(*) AS n FROM allocations').get().n,7);
});

test('options B and C, explicit downstream date and partial work require the expected review',async t=>{
  const f=await fixture(t,{partial:true});
  const body={...f.input,option:'B'};
  assert.equal((await f.service.makePlan(body)).blocked,true);
  body.changes={cook:{action:'move',reviewed:true},process:{action:'keep',reviewed:true},pack:{action:'keep',reviewed:true}};
  const b=await f.service.makePlan(body);
  assert.equal(b.blocked,false);
  assert.ok(b.warnings.some(warning=>warning.includes('already exceeds the approved forecast')));
  assert.deepEqual(b.actions.map(row=>row.name),['Cook']);
  await assert.rejects(f.service.makePlan({...body,changes:{done:{action:'move'}}}),/allowed actions/);
  const a=await f.service.makePlan({...body,option:'A',changes:{...body.changes,process:{action:'move',date:wednesday,reviewed:true}}});
  assert.equal(a.actions.find(row=>row.name==='Process').proposed,wednesday);
  const c={...body,option:'C',changes:{...body.changes,pack:{action:'unschedule',reviewed:true}}};
  assert.equal((await f.service.execute(f.apply(c,await f.service.makePlan(c)))).status,'done');
  const active=await f.allocationRows();
  assert.ok(!active.some(row=>row.requirement_id==='pack'));
  assert.equal(active.find(row=>row.requirement_id==='process').work_date,monday);
  assert.equal(active.find(row=>row.requirement_id==='done').work_date,friday);
  assert.equal(f.primary.prepare("SELECT COUNT(*) AS n FROM allocations WHERE requirement_id='pack'").get().n,2);
});

test('split calendar receipt detects partial persistence and safely retries',async t=>{
  const f=await fixture(t,{split:true});
  const body={...f.input,operatingDays};
  const input=f.apply(body,await f.service.makePlan(body));
  f.failOnce();
  const failure=await f.service.execute(input);
  assert.equal(failure.status,'allocations_pending');
  assert.equal(JSON.parse((await f.read(monday)).tasks).batchHijnx[0].batch_id,f.id);
  assert.ok((await f.allocationRows()).some(row=>row.requirement_id==='cook'&&row.work_date===friday));
  await assert.rejects(f.service.pendingGuard(f.id),/pending/);
  assert.equal((await f.service.retry(input.requestId)).status,'done');
  assert.equal((await f.service.retry(input.requestId)).replayed,true);
  assert.equal(f.primary.prepare('SELECT COUNT(*) AS n FROM allocations').get().n,7);
});

test('confirmed Saturday operating days count in both directions',()=>{
  const saturday='2026-12-12';
  const {translatedDate}=create;
  const operating=new Set([1,2,3,4,5,6]);
  assert.equal(translatedDate(friday,saturday,monday,operating),tuesday);
  assert.equal(translatedDate(monday,saturday,friday,operating),'2026-12-10');
});
