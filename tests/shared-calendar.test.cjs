const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const {createSharedCalendar,projection,targetKey}=require('../server/shared-calendar');
const {createCalendarStore,revision}=require('../server/calendar-store');
const {preview,plan}=require('../server/calendar-authority-migration');
const move=require('../server/move-calendar-event');
const friday='2026-12-11',monday='2026-12-14';

test('shared planning contract, durable retry, cancellation, stale replay and transactional checklist',async t=>{
  const primary=new DatabaseSync(':memory:'),shared=new DatabaseSync(':memory:');
  t.after(()=>{primary.close();shared.close();});
  for(const db of [primary,shared])db.exec('CREATE TABLE schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT,updated_at TEXT)');
  primary.exec('CREATE TABLE shared_schedule_authority(id,target_key,authority_id); CREATE TABLE observations(revision TEXT)');
  const url='file:shared-test',id=randomUUID();
  primary.prepare('INSERT INTO shared_schedule_authority VALUES (1,?,?)').run(targetKey(url),'authority-test');
  let unavailable=false,failObservation=false;
  const runSql=async(sql,args=[],db=primary)=>db.prepare(sql).run(...args);
  const getSql=async(sql,args=[],db=primary)=>db.prepare(sql).get(...args);
  const allSql=async(sql,args=[],db=primary)=>db.prepare(sql).all(...args);
  const withTransaction=async(fn,db=primary)=>{
    if(unavailable&&db===shared)throw Error('Shared calendar unavailable');
    db.exec('BEGIN');
    try{const result=await fn(db);db.exec('COMMIT');return result;}
    catch(error){db.exec('ROLLBACK');throw error;}
  };
  const config={primary,shared,url,allSql,getSql,runSql,withTransaction};
  let worker=createSharedCalendar(config);await worker.initialize();
  const store=createCalendarStore({database:primary,getSql,runSql,withTransaction,
    onCommit:async(previous,saved,actor,tx)=>{
      if(actor?.employee)await runSql('INSERT INTO observations VALUES (?)',[saved.revision],tx);
      if(failObservation)throw Error('Observation denied');
      await worker.enqueue(previous,saved,tx);
    }});
  const read=(day,db=shared)=>getSql('SELECT * FROM schedule_days WHERE schedule_date=?',[day],db);
  const payload=(units,complete=false)=>JSON.stringify({batchHijnx:[{item:'Test',units,batch_id:id,employee_id:41,
    checklist:{cooking:complete}}],processingTasks:[{batch_id:id,text:'Private planning'}],
    events:[{title:'Display event',date:friday}],tasks:[{text:'Display task',days:1,assignments:['private']}],
    testPickups:[{items:['Display pickup']}]});
  let saved=await store.save(friday,'missing',()=>payload('5000'));
  await worker.flush();
  const projected=JSON.parse((await read(friday)).tasks);
  assert.deepEqual(projected.batchHijnx,[{item:'Test',units:'5000',batch_id:id,checklist:{cooking:false}}]);
  assert.equal(projected.events[0].title,'Display event');
  assert.equal(projected.tasks[0].assignments,undefined);
  assert.equal(projected.processingTasks,undefined);
  saved=await store.save(friday,saved.revision,()=>payload('5100'));
  const stale=(await allSql('SELECT * FROM shared_schedule_outbox'))[0];
  await worker.flush();
  unavailable=true;
  const moved=await move({kind:'batch',batch_id:id,sourceDate:friday,targetDate:monday,sourceRevision:saved.revision,targetRevision:'missing',
    reviewedTaskDates:{}},{database:primary,withTransaction,getSql,runSql,onScheduleChange:worker.enqueue});
  assert.equal(moved.length,2);
  await assert.rejects(worker.flush(),/unavailable/);
  assert.deepEqual((await worker.status()).pendingDates,[friday,monday]);
  const current=await store.save(monday,moved[1].revision,()=>payload('5100',true),{employee:1});
  assert.equal((await getSql('SELECT revision FROM observations')).revision,current.revision);
  failObservation=true;
  await assert.rejects(store.save(monday,current.revision,()=>payload('5100'),{employee:1}),/Observation denied/);
  assert.equal(revision(await read(monday,primary)),current.revision);
  assert.equal((await allSql('SELECT * FROM observations')).length,1);
  failObservation=false;
  worker=createSharedCalendar(config);await worker.initialize();
  unavailable=false;await worker.flush();await worker.flush();
  assert.equal(JSON.parse((await read(friday)).tasks).batchHijnx.length,0);
  assert.deepEqual(JSON.parse((await read(monday)).tasks).batchHijnx,[{item:'Test',units:'5100',batch_id:id,checklist:{cooking:true}}]);
  assert.equal((await worker.status()).stale,false);
  await runSql('UPDATE shared_schedule_outbox SET generation=?,published=0,payload=? WHERE schedule_date=?',
    [stale.generation,stale.payload,friday]);
  await worker.flush();
  assert.equal(JSON.parse((await read(friday)).tasks).batchHijnx.length,0);
  await store.save(monday,current.revision,()=>JSON.stringify({batchHijnx:[]}));
  await worker.flush();
  assert.equal(JSON.parse((await read(monday)).tasks).batchHijnx.length,0);
});

test('migration preview preserves both conflicting payloads and refuses stale or duplicate selections',()=>{
  const id=randomUUID();
  const row=(schedule_date,units,date='old')=>({schedule_date,tasks:JSON.stringify({batchHijnx:[{batch_id:id,item:'Test',units}]}),updated_at:date});
  const primary=[row(friday,'1')],shared=[row(friday,'2','new')];
  const original=structuredClone([primary,shared]);
  const report=preview(primary,shared);
  assert.deepEqual([primary,shared],original);
  assert.equal(report.rows[0].status,'conflict');
  assert.throws(()=>plan(report,report.checksum,{}),/Choose/);
  assert.throws(()=>plan(report,'old',{[friday]:'shared'}),/changed/);
  const reviewed=plan(report,report.checksum,{[friday]:'shared'})[0];
  assert.equal(reviewed.primary.tasks,primary[0].tasks);
  assert.equal(reviewed.selected.tasks,shared[0].tasks);
  const duplicate=preview(primary,[...shared,row(monday,'3')]);
  assert.throws(()=>plan(duplicate,duplicate.checksum,{[friday]:'shared'}),/Duplicate permanent batch ID/);
  assert.equal(JSON.parse(projection(JSON.stringify({batchSb:[{item:'SB',units:3}]}))).batchSb[0].units,3);
});
