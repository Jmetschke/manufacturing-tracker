const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const createLabor = require('../server/production-labor');
const createRequirements = require('../server/production-requirements');
const createSnapshots = require('../server/production-forecast-snapshots');
const moveBatch = require('../server/move-calendar-batch');

async function fixture(t,planningRates) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT, batch_size REAL);
    INSERT INTO items VALUES (1,'Product',5000),(2,'Other',5000);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO tasks VALUES (1,'Counting (5''s)');
    CREATE TABLE time_logs(id INTEGER PRIMARY KEY, duration_seconds INTEGER, quantity INTEGER);
    INSERT INTO time_logs VALUES (1,400,100);
    CREATE TABLE schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT);`);
  const batch = randomUUID(), sibling = randomUUID();
  const source = { batchHijnx:[{item:'Product',batch_id:batch,units:'5000'}, {item:'Product',batch_id:sibling,units:'5000'}],
    processingTasks:[] };
  const put = (date,value) => db.prepare('INSERT OR REPLACE INTO schedule_days VALUES (?,?)').run(date,JSON.stringify(value));
  put('2026-12-10',source);
  let pending = Promise.resolve();
  const clock = () => new Date('2026-12-10T19:00:00Z');
  const store = {
    runSql:async (sql,args=[]) => db.prepare(sql).run(...args),
    getSql:async (sql,args=[]) => db.prepare(sql).get(...args),
    allSql:async (sql,args=[]) => db.prepare(sql).all(...args),
    withTransaction(operation) {
      const work = pending.then(async () => {
        db.exec('BEGIN IMMEDIATE');
        try { const result = await operation(db); db.exec('COMMIT'); return result; }
        catch(error) { db.exec('ROLLBACK'); throw error; }
      });
      pending = work.catch(() => {});
      return work;
    },
    clock
  };
  const labor = createLabor({...store,calendarRows:() => store.allSql('SELECT * FROM schedule_days'),parseCalendar:JSON.parse});
  const requirements = createRequirements({...store,planningRates});
  const snapshots = createSnapshots({...store,labor,requirements,requireAdmin:(req,res) => req.admin || (res.status(403).json({}),false)});
  await requirements.initialize();
  await snapshots.initialize();
  return { db,batch,sibling,source,put,labor,snapshots,requirements };
}
const request = value => ({...value,requestId:randomUUID()});
const basis = unit => ({unit,confirmed:true});
const rule = (method,factor,rounding='exact') => ({method,factor,rounding,confirmed:true});

async function publish(requirements,itemId,seconds = 4) {
  const draft = await requirements.create(itemId,request({mode:'blank'}));
  const counted = {
    id:randomUUID(),name:'Counting',taskId:1,timingTaskId:1,phase:'Packaging',designation:'required',
    disposition:'included',reviewed:true,reviewNote:'Confirmed piece rate and separate output',
    handledPieceLabor:true,taskBasis:basis('piece'),timingBasis:basis('piece'),scheduleConversion:rule('unit',1),
    outputSource:'handled',outputBasis:basis('other: groups'),outputConversion:rule('group',5,'down'),labor:{method:'quantity'}
  };
  const conditional = {...counted,id:randomUUID(),name:'Spot check',phase:'Processing',designation:'conditional',
    condition:'A spot check is requested',rateState:'unresolved',unresolvedReason:'Timing not available'};
  let profile = await requirements.save(draft.id,request({revision:draft.revision,config:{
    batchBasis:basis('piece'),batchQuantity:5000,effectiveDate:'2026-12-10',processConfirmed:true,processReview:'Confirmed'
  },requirements:[counted,conditional]}));
  profile = await requirements.approve(draft.id,request({revision:profile.revision,requirementId:counted.id,source:'manual',
    seconds,estimate:true,reason:'Test rates'}));
  profile = await requirements.publish(draft.id,request({revision:profile.revision,reason:'Fixture process'}));
  return {profile,conditional};
}

test('original forecast is immutable, idempotent, explicit, and stable through changes to the product profiles and batch', async t => {
  const { db,batch,source,put,labor,snapshots,requirements } = await fixture(t);
  const {profile,conditional} = await publish(requirements,1);
  const historyBefore = await snapshots.history(batch);
  assert.equal(historyBefore.snapshots.length,0);
  await requirements.forecastPreview(profile.id,{batchQuantity:400,apply:[],skip:[conditional.id]});
  assert.equal((await snapshots.history(batch)).snapshots.length,0);
  const firstInput = request({versionId:profile.id,previousId:null,batchState:historyBefore.batch.state,basis:'piece',
    apply:[],skip:[],purpose:'Original'});
  const [original,replay] = await Promise.all([snapshots.save(batch,firstInput),snapshots.save(batch,firstInput)]);
  assert.deepEqual(original,replay);
  assert.equal(original.estimate.knownLaborSeconds,20000);
  assert.equal(original.estimate.totalLaborSeconds,null);
  assert.equal(original.estimate.rows[0].approvedRate.approvedAt,'2026-12-10T19:00:00.000Z');
  assert.equal(original.estimate.rows[0].finishedOutputQuantity,1000);
  assert.deepEqual(original.estimate.phaseTotals,[
    { phase:'Packaging',knownLaborSeconds:20000,totalLaborSeconds:20000,unresolved:0 },
    { phase:'Processing',knownLaborSeconds:null,totalLaborSeconds:null,unresolved:1 }
  ]);
  assert.throws(() => db.prepare("UPDATE production_forecast_snapshots SET purpose='other' WHERE id=?").run(original.id),/immutable/);
  assert.throws(() => db.prepare('DELETE FROM production_forecast_snapshots').run(),/immutable/);
  await assert.rejects(snapshots.save(batch,{...firstInput,purpose:'Different'}),{status:409});
  await assert.rejects(snapshots.save(batch,request({...firstInput})),{status:409});
  db.prepare('INSERT INTO time_logs VALUES (2,900,100)').run();
  assert.equal((await snapshots.history(batch)).snapshots[0].estimate.rows[0].approvedRate.seconds,4);
  const targetPayload = {batchHijnx:[],processingTasks:[]};
  moveBatch(source,targetPayload,{
    batch_id:batch,batchType:'hijnx',batchIndex:0,item:'Product',sourceDate:'2026-12-10',targetDate:'2026-12-11'
  });
  put('2026-12-10',source);
  put('2026-12-11',targetPayload);
  const moved = await snapshots.history(batch);
  assert.equal(moved.batch.date,'2026-12-11');
  assert.equal(moved.snapshots[0].reviewNeeded,false);
  const relocated = targetPayload.batchHijnx.find(row => row.batch_id === batch);
  relocated.units = '5003';
  relocated.employee = 'New employee';
  targetPayload.batchHijnx.unshift({item:'Product',units:'75',batch_id:randomUUID()});
  put('2026-12-11',targetPayload);
  const changed = await snapshots.history(batch);
  assert.equal(changed.snapshots[0].reviewNeeded,true);
  assert.equal(changed.batch.quantity,5003);
  assert.ok((await snapshots.batches(1)).some(row => row.id === batch));
  const newer = await publish(requirements,1,8);
  const beforeLogs = db.prepare('SELECT * FROM time_logs').all();
  const beforeCalendar = db.prepare('SELECT * FROM schedule_days ORDER BY schedule_date').all();
  const revision = { ...firstInput,versionId:newer.profile.id,previousId:original.id,skip:[newer.conditional.id],purpose:'Revision' };
  await assert.rejects(snapshots.save(batch,request(revision)),{status:409});
  const body = { ...revision,batchState:changed.batch.state };
  const updates = await Promise.allSettled([snapshots.save(batch,request(body)),snapshots.save(batch,request(body))]);
  assert.equal(updates.find(row => row.status === 'rejected').reason.status,409);
  const saved = updates.find(row => row.status === 'fulfilled').value;
  assert.equal(saved.previous_id,original.id);
  assert.equal(saved.profile_version_id,newer.profile.id);
  assert.equal(saved.estimate.totalLaborSeconds,40024);
  assert.equal(saved.estimate.rows[0].finishedOutputQuantity,1000);
  assert.equal(saved.estimate.rows[0].handledPieces,5003);
  assert.equal(saved.estimate.rows[0].laborQuantity,5003);
  const after = await snapshots.history(batch);
  assert.deepEqual(after.snapshots[1].estimate,original.estimate);
  assert.equal(after.snapshots[0].reviewNeeded,false);
  assert.equal(after.snapshots[1].reviewNeeded,true);
  assert.deepEqual(db.prepare('SELECT * FROM time_logs').all(),beforeLogs);
  assert.deepEqual(db.prepare('SELECT * FROM schedule_days ORDER BY schedule_date').all(),beforeCalendar);
  assert.equal((await labor.choices(undefined,batch)).batches[0].id,batch);
});

test('missing basis, profile mismatch, missing quantity, and authorization preserve forecast safety', async t => {
  const { batch,source,put,snapshots,requirements } = await fixture(t);
  const {profile,conditional} = await publish(requirements,1);
  const wrong = await publish(requirements,2);
  const {batch:current} = await snapshots.history(batch);
  const body = {versionId:profile.id,batchState:current.state,previousId:null,basis:'piece',apply:[],skip:[conditional.id],purpose:'Review'};
  await assert.rejects(snapshots.save(batch,request({...body,basis:'bag'})),/scheduled basis/);
  await assert.rejects(snapshots.save(batch,request({...body,versionId:wrong.profile.id})),/for this batch product/);
  source.batchHijnx[0].units = '';
  put('2026-12-10',source);
  const unresolved = await snapshots.history(batch);
  const snapshot = await snapshots.save(batch,request({...body,batchState:unresolved.batch.state}));
  assert.equal(snapshot.estimate.totalLaborSeconds,null);
  assert.equal(snapshot.estimate.knownLaborSeconds,null);
  assert.match(snapshot.estimate.warnings.join(' '),/quantity is missing/);
  put('2026-12-10',{batchHijnx:[],processingTasks:[]});
  const absent = await snapshots.history(batch);
  assert.equal(absent.batch,null);
  assert.equal(absent.snapshots[0].id,snapshot.id);
  assert.equal(absent.snapshots[0].reviewNeeded,true);
  const routes = [];
  snapshots.register({get:(path,fn) => routes.push(fn),post:(path,fn) => routes.push(fn)});
  for (const route of routes) {
    const res = {status(code) { this.code = code; return this; }, json() {} };
    await route({admin:false},res);
    assert.equal(res.code,403);
  }
});

test('resolved rates are pinned in reviewed new snapshots and later cache evidence requires explicit revision',async t=>{
  const {createPlanningRates}=require('../server/production-planning-rates');
  const {key}=require('../server/production-rate-catalog');
  const {SOURCE}=require('../server/production-rate-resolution');
  let context={entries:[],cache:null};
  const planning=createPlanningRates({location:'IL',review:{view:async()=>context}});
  const {db,batch,snapshots,requirements}=await fixture(t,planning);
  const {profile,conditional}=await publish(requirements,1),req=profile.requirements[0];
  const inputs={versionId:profile.id,basis:'piece',apply:[],skip:[conditional.id],purpose:'Original local forecast'};
  const batchState=(await snapshots.history(batch)).batch.state;
  const original=await snapshots.save(batch,request({...inputs,batchState,previousId:null}));
  const before=db.prepare('SELECT snapshot_json FROM production_forecast_snapshots WHERE id=?').get(original.id).snapshot_json;
  const identity={productKey:'shared-product',taskKey:'shared-task',processScope:'reviewed',basis:'per-unit',unit:'piece',batchSize:{quantity:5000,unit:'piece'}};
  const remote={source:SOURCE.acceptedRemote,origin:'NY',originSource:SOURCE.completed,identity,value:2,evidenceRevision:'sample-1',
    calculatedAt:'2026-12-10T18:00:00.000Z',sample:{batchCount:2,quantity:100,personSeconds:200},approval:{decisionId:randomUUID(),approvedAt:'2026-12-10T19:00:00.000Z'}};
  context={entries:[{localKey:key('IL','requirement',[1,req.id]),profileId:profile.id,identity,effective:remote}],cache:{fresh:true,retrievedAt:'2026-12-10T18:00:00.000Z'}};
  const current=await requirements.forecastPreview(profile.id,{batchQuantity:5000,apply:[],skip:[conditional.id]});
  assert.equal(current.totalLaborSeconds,10000);assert.equal(current.rows[0].rateProvenance.source,SOURCE.acceptedRemote);
  await assert.rejects(snapshots.save(batch,request({...inputs,batchState,previousId:original.id})),/Calculate the current forecast/);
  const revised=await snapshots.save(batch,request({...inputs,batchState,previousId:original.id,rateResolutionRevision:current.rateResolutionRevision}));
  assert.equal(revised.estimate.rows[0].rateProvenance.origin,'NY');assert.equal(revised.estimate.totalLaborSeconds,10000);
  context={entries:[],cache:{fresh:false}};
  assert.equal((await requirements.forecastPreview(profile.id,{batchQuantity:5000,apply:[],skip:[conditional.id]})).totalLaborSeconds,20000);
  await assert.rejects(snapshots.save(batch,request({...inputs,batchState,previousId:revised.id,rateResolutionRevision:current.rateResolutionRevision})),/evidence changed/);
  assert.equal(db.prepare('SELECT snapshot_json FROM production_forecast_snapshots WHERE id=?').get(original.id).snapshot_json,before);
  assert.equal((await snapshots.history(batch)).snapshots[0].estimate.totalLaborSeconds,10000);
  assert.equal((await requirements.find(profile.id)).requirements[0].approval.seconds,4);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM time_logs').get().n,1);
});
