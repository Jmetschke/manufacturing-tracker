const assert=require('node:assert/strict');
const {test}=require('node:test');
const {DatabaseSync}=require('node:sqlite');
const create=require('../server/checklist-confirmations');
const {createCalendarStore,revision}=require('../server/calendar-store');

test('split checklist and receipt are atomic; failed audit delivery survives restart and preserves identity',async t=>{
  const calendar=new DatabaseSync(':memory:'),primary=new DatabaseSync(':memory:');
  t.after(()=>{calendar.close();primary.close();});
  calendar.exec("CREATE TABLE schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT,updated_at TEXT); INSERT INTO schedule_days VALUES('2026-12-16','[]','')");
  primary.exec('CREATE TABLE production_checklist_observations(batch_id TEXT,step TEXT,checked INTEGER,calendar_revision TEXT,recorded_at TEXT,employee_id INTEGER)');
  const runSql=async(sql,args,db)=>db.prepare(sql).run(...args);
  const getSql=async(sql,args,db)=>db.prepare(sql).get(...args);
  const allSql=async(sql,args,db)=>db.prepare(sql).all(...args);
  const withTransaction=async(fn,db)=>{
    db.exec('BEGIN IMMEDIATE');
    try { const value=await fn(db);db.exec('COMMIT');return value; }
    catch(error) {db.exec('ROLLBACK');throw error;}
  };
  const options={calendar,primary,location:'NY',runSql,getSql,allSql,withTransaction};
  const receipts=create(options);
  await receipts.initialize();
  const store=createCalendarStore({database:calendar,mirrorDatabase:null,runSql,getSql,withTransaction,commitReceipt:receipts.commit});
  const record={operationId:'demo-op',batchId:'demo-batch',profileVersionId:'demo-version',employeeId:7,
    recordedAt:'2026-12-16T15:00:00.000Z',directTaskId:'second',precedingTaskIds:['first'],
    tasks:[{id:'first',checklistKey:'cooking',changedChecklist:true,direct:false},
      {id:'second',checklistKey:'packaging',changedChecklist:true,direct:true}]};
  const day='2026-12-16',previous=await store.read(day);
  const save=()=>store.save(day,revision(previous),()=>JSON.stringify(['cooking','packaging']),{receipt:record});
  calendar.exec("CREATE TRIGGER fail_receipt BEFORE INSERT ON production_checklist_receipts BEGIN SELECT RAISE(ABORT,'receipt failed'); END");
  await assert.rejects(save(),/receipt failed/);
  assert.equal((await store.read(day)).tasks,'[]');
  assert.equal(await receipts.get(record.operationId),null);
  calendar.exec('DROP TRIGGER fail_receipt');
  await save();
  await assert.rejects(save(),{status:409});
  assert.deepEqual(JSON.parse((await store.read(day)).tasks),['cooking','packaging']);
  assert.equal((await receipts.history(record.batchId))[0].directTaskId,'second');
  assert.equal((await create({...options,location:'IL'}).history()).length,0);
  assert.equal((await receipts.history('other-batch')).length,0);
  primary.exec("CREATE TRIGGER fail_delivery BEFORE INSERT ON production_checklist_observations BEGIN SELECT RAISE(ABORT,'audit unavailable'); END");
  await assert.rejects(receipts.flush(),/audit unavailable/);
  assert.deepEqual({...await receipts.status()},{pending:1,failed:1,oldest:record.recordedAt});
  assert.equal((await receipts.get(record.operationId)).employeeId,7);
  assert.equal(primary.prepare('SELECT COUNT(*) AS n FROM production_checklist_receipts').get().n,0);
  primary.exec('DROP TRIGGER fail_delivery');
  const restarted=create(options);
  await restarted.initialize();
  await Promise.all([restarted.flush(),restarted.flush()]);
  assert.equal((await restarted.status()).pending,0);
  calendar.prepare('UPDATE production_checklist_receipts SET synchronized=0').run();
  await restarted.flush();
  const saved=primary.prepare('SELECT step,recorded_at,employee_id FROM production_checklist_observations ORDER BY rowid').all();
  assert.deepEqual(saved.map(row=>Object.values(row)),[['cooking',record.recordedAt,7],['packaging',record.recordedAt,7]]);
  const correction={...record,operationId:'correction',employeeId:null,recordedAt:'2026-12-17T15:00:00.000Z',
    actor:'administrator',reviewer:'Declared reviewer',tasks:[{id:'first',checklistKey:'cooking',changedChecklist:true,completed:false}],
    laborEntries:[{id:'first',seconds:7200,basis:'person-hours',mode:'total'}]};
  const current=await store.read(day);
  await store.save(day,revision(current),()=>JSON.stringify(['packaging']),{receipt:correction});
  await restarted.flush();
  assert.equal((await restarted.get('correction')).laborEntries[0].seconds,7200);
  assert.equal(primary.prepare('SELECT checked FROM production_checklist_observations ORDER BY rowid DESC LIMIT 1').get().checked,0);

});
