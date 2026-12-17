const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const create = require('../server/production-requirements');
const rules = require('../server/production-requirement-config');

async function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT, batch_size REAL, production_company TEXT);
    INSERT INTO items VALUES (1,'Alpha',20,'Hijnx'),(2,'Beta',40,'Hijnx'),(3,'Swag',NULL,NULL);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO tasks VALUES (1,'Portion'),(2,'Sealing'),(3,'Duplicate'),(4,'duplicate'),(5,'Counting (5''s)');
    CREATE TABLE item_task_assignments(item_id INTEGER,task_id INTEGER);
    INSERT INTO item_task_assignments VALUES(1,1);
    CREATE TABLE time_logs(id INTEGER PRIMARY KEY, duration_seconds INTEGER,quantity INTEGER);
    INSERT INTO time_logs VALUES (1,300,20);
    CREATE TABLE schedule_days(schedule_date TEXT,tasks TEXT);
    INSERT INTO schedule_days VALUES ('2026-12-10','{"batchHijnx":["Alpha"]}')`);
  const inspect = async (query, csv, { itemId, taskId }) => {
    const row = db.prepare('SELECT SUM(duration_seconds) AS seconds,SUM(quantity) AS quantity,COUNT(*) AS valid FROM time_logs').get();
    const exact = { ...row, secondsPerUnit: row.seconds / row.quantity, products: ['Alpha'], first: '2026-01-01', last: '2026-01-02' };
    return { warnings:['Potential ambiguous alias'], requirements: [
      { id:taskId || 1, name:"Portion", sources:['Calendar template','Historical log'], phase:'Packaging',
        mapping:[], exact:taskId===2?{}:exact, warnings:['Small sample'], family:[{...exact,name:'Existing pool',warnings:['Small sample']}],
        taskWide:{...exact,warnings:['Small sample']}, references:[{task_name:"Portion",average_seconds_per_unit:30,source_file_name:'old.pdf'}] },
      { id:3, name:'Duplicate', sources:['Item-task assignment'], phase:'Other or Unclassified',
        mapping:['Multiple task IDs share this name'], exact:{},warnings:[],family:[],references:[] }
    ] };
  };
  let pending = Promise.resolve();
  const service = create({
    runSql: async (sql,args = []) => db.prepare(sql).run(...args),
    getSql: async (sql,args = []) => db.prepare(sql).get(...args),
    allSql: async (sql,args = []) => db.prepare(sql).all(...args),
    readiness: { inspect }, requireAdmin: (req,res) => req.admin || (res.status(403).json({}),false),
    clock: () => new Date('2026-12-10T20:00:00Z'),
    withTransaction: operation => {
      const job = pending.then(async () => {
        db.exec('BEGIN IMMEDIATE');
        try { const result = await operation(db); db.exec('COMMIT'); return result; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
      });
      pending = job.catch(() => {});
      return job;
    }
  });
  await service.initialize();
  return { db, service };
}
const request = body => ({ ...body, requestId: randomUUID() });
const basis = unit => ({ unit, confirmed:true });
const conversion = (method, factor, rounding = 'exact') => ({ method,factor,rounding,confirmed:true });
const setting = () => ({ batchQuantity:20,batchBasis:basis('piece'),outputBasis:basis('retail unit'),
  effectiveDate:'2026-12-10',processConfirmed:true,processReview:'Reviewed process and alternatives' });
const requirement = (values = {}) => ({
  id:randomUUID(), name:'Count', phase:'Packaging', designation:'required',disposition:'included', reviewed:true,reviewNote:'Reviewed this operation',
  taskId:1,timingTaskId:1,taskBasis:basis('other: groups of five'),timingBasis:basis('piece'),outputBasis:basis('retail unit'),
  scheduleConversion:conversion('group',5,'up'),timingConversion:conversion('ratio',5),
  labor:{method:'setup-plus-quantity',setupSeconds:30,waitingSeconds:90},rateState:'unresolved',unresolvedReason:'Pending approval', ...values
});

test('ordinary assignments publish a distinct ordered version with missing timing and preserve historical versions', async t => {
  const {db,service}=await fixture(t);
  const starting=await service.assignments(1);
  assert.deepEqual(starting.rows.map(row=>[row.key,row.historicalSeconds]),[['task:1',15]]);
  const command=request({versionId:null,keys:['task:2','task:1']});
  const saved=await service.saveAssignments(1,command);
  assert.equal(saved.status,'published');
  assert.deepEqual(await service.saveAssignments(1,command),saved);
  assert.equal(saved.requirements[0].approval,null);
  const current=await service.assignments(1);
  assert.deepEqual(current.rows.map(row=>[row.taskId,row.historicalSeconds]),[[2,null],[1,15]]);
  assert.equal(current.incomplete,true);
  const preview=await service.forecastPreview(saved.id,{batchQuantity:20,apply:[]});
  assert.equal(preview.totalLaborSeconds,null);
  const second=await service.saveAssignments(1,request({versionId:saved.id,keys:[saved.requirements[1].id]}));
  assert.equal(second.requirements[0].id,saved.requirements[1].id);
  assert.deepEqual((await service.find(saved.id)).requirements,saved.requirements);
  assert.equal(db.prepare('SELECT COUNT(*) AS n FROM time_logs').get().n,1);
  await assert.rejects(service.saveAssignments(1,request({versionId:saved.id,keys:[]})),{status:409});
  await assert.rejects(service.saveAssignments(1,request({versionId:second.id,keys:['task:1',second.requirements[0].id]})),/distinct/);
});

test('diagnostic imports require review and do not duplicate a draft or change legacy data', async t => {
  const { db, service } = await fixture(t);
  const before = db.prepare('SELECT * FROM time_logs').all(), schedule = db.prepare('SELECT * FROM schedule_days').all();
  const cmd = request({mode:'import'});
  const [first, replay] = await Promise.all([service.create(1,cmd),service.create(1,cmd)]);
  assert.deepEqual(first,replay);
  assert.equal(first.status,'draft');
  assert.equal(first.requirements.length,2);
  assert.equal(first.requirements[0].taskId,1);
  assert.equal(first.requirements[0].timingTaskId,null);
  assert.equal(first.requirements[1].taskId,null);
  assert.match(first.requirements[1].mappingIssues.join(' '),/Multiple task IDs/);
  assert.ok(first.requirements.every(req => req.disposition === 'suggested' && !req.approval));
  await assert.rejects(service.create(1,request({mode:'import'})),{status:409});
  await assert.rejects(service.create(1,{...cmd,mode:'blank'}),{status:409});
  await assert.rejects(service.save(first.id,request({revision:1,config:setting(),requirements:[]})),/Exclude saved/);
  await assert.rejects(service.publish(first.id,request({revision:1,reason:'Try unreviewed draft'})), error => error.issues.length > 0);
  await assert.rejects(service.create(3,request({mode:'blank'})),/manufacturing/);
  assert.deepEqual(db.prepare('SELECT * FROM time_logs').all(),before);
  assert.deepEqual(db.prepare('SELECT * FROM schedule_days').all(),schedule);
});

test('quantity methods require explicit compatible measurements, positive factors, and rounding', () => {
  assert.throws(() => rules.normalizeRequirement(requirement({ taskBasis:basis('made up basis') })),/measurement basis/);
  assert.throws(() => rules.normalizeRequirement(requirement({ scheduleConversion:conversion('group',0) })),/numeric/);
  assert.throws(() => rules.calculated(conversion('unit',1),20,basis('piece'),basis('package')),/matching bases/);
  assert.throws(() => rules.calculated(conversion('weight',1000),2,basis('kg'),basis('ml')),/explicit weight units/);
  assert.equal(rules.calculated(conversion('weight',1000),2,basis('kg'),basis('g')),2000);
  assert.equal(rules.calculated(conversion('group',5,'up'),21,basis('piece'),basis('other: groups of five')),5);
  assert.equal(rules.calculated(conversion('group',5,'down'),21,basis('piece'),basis('other: groups of five')),4);
  assert.equal(rules.calculated(conversion('group',5,'nearest'),23,basis('piece'),basis('other: groups of five')),5);
  assert.equal(rules.calculated(conversion('group',5),21,basis('piece'),basis('other: groups of five')),4.2);
  assert.equal(rules.calculated(conversion('fixed',2),99,basis('piece'),basis('occurrence')),2);
  assert.throws(() => rules.calculated(conversion('fixed',2),99,basis('piece'),basis('occurrence'),true),/must scale/);
});

test('versioned approvals, alternatives, partial publication, preview, concurrency and safe copying', async t => {
  const { db, service } = await fixture(t);
  const draft = await service.create(1,request({mode:'blank'}));
  const first = requirement();
  const alternative = requirement({ name:'Alternative count',designation:'conditional',condition:'Use the hand count when machine is down',
    alternative:'count methods', labor:{method:'fixed-occurrence'},taskBasis:basis('occurrence'),scheduleConversion:conversion('fixed',2) });
  const optional = requirement({ name:'Second check',designation:'optional',labor:{method:'manual'},taskBasis:basis('occurrence'),
    scheduleConversion:conversion('fixed',1) });
  const config = setting();
  const command = request({revision:1,config,requirements:[first,alternative,optional]});
  const results = await Promise.allSettled([service.save(draft.id,command),service.save(draft.id,request({...command,config:{...config,notes:'other editor'}}))]);
  assert.equal(results.filter(row => row.status === 'fulfilled').length,1);
  assert.equal(results.find(row => row.status === 'rejected').reason.status,409);
  let version = await service.find(draft.id);
  assert.equal(version.requirements.filter(req => req.taskId === 1).length,3);
  const rates = await service.candidates(1,1,{from:'2026-01-01'});
  assert.deepEqual(rates.map(rate => rate.source),['exact','family','task-wide','imported']);
  const historical = request({ revision:version.revision,requirementId:first.id,source:'exact',token:rates[0].token,from:'2026-01-01',
    reason:'Chose exact history' });
  await assert.rejects(service.approve(draft.id,historical),/Acknowledge/);
  version = await service.approve(draft.id,{...historical,acknowledged:true,acknowledgment:'Verified despite the small sample.'});
  assert.equal(version.requirements[0].approval.seconds,15);
  assert.equal(version.requirements[0].approval.basis,'piece');
  const afterSetup = await service.preview(version.id,{requirementId:first.id,batchQuantity:21});
  assert.deepEqual([afterSetup.taskQuantity, afterSetup.timingQuantity, afterSetup.laborSeconds, afterSetup.waitingSeconds, afterSetup.issues],
    [5,25,405,90,[]]);
  const manual = request({revision:version.revision,requirementId:alternative.id,source:'manual',seconds:120,reason:'Manual study'});
  await assert.rejects(service.approve(draft.id,manual),/designate/);
  version = await service.approve(draft.id,{...manual,estimate:true});
  assert.equal((await service.preview(version.id,{requirementId:alternative.id,batchQuantity:20,occurrences:4})).laborSeconds,480);
  assert.equal(version.review.confirmedCount,3);
  assert.equal(version.review.approved,2);
  assert.equal(version.review.forecastReady,false);
  assert.equal(version.review.missingRates,1);
  const published = await service.publish(version.id,request({revision:version.revision,reason:'Reviewed manufacturing process'}));
  assert.equal(published.status,'published');
  assert.equal((await service.summaries()).get(1).forecastStatus,'Published with forecast gaps');
  assert.throws(() => db.prepare("UPDATE production_profile_versions SET requirements_json = '[]' WHERE id = ?").run(published.id),/immutable/);
  await assert.rejects(service.save(published.id,request({revision:published.revision,config,requirements:[]})),{status:409});
  db.exec('INSERT INTO time_logs VALUES (2,900,10)');
  assert.equal((await service.candidates(1,1))[0].seconds,40);
  assert.equal((await service.find(published.id)).requirements[0].approval.seconds,15);
  const next = await service.create(1,request({ mode:'copy',sourceVersionId:published.id }));
  assert.equal(next.profile_id,published.profile_id);
  assert.equal(next.version,2);
  assert.equal(next.requirements[0].id,first.id);
  assert.equal(next.requirements[0].approval.seconds,15);
  assert.equal(next.config.effectiveDate,null);
  const cross = await service.create(2,request({ mode:'copy',sourceVersionId:published.id,
    copy:{ mappings:true,bases:true,conversions:true,labor:true,rates:true } }));
  assert.notEqual(cross.requirements[0].id,first.id);
  assert.equal(cross.requirements[0].approval,null);
  assert.equal(cross.requirements[0].copiedRate.seconds,15);
  assert.equal(cross.requirements[0].taskBasis.confirmed,false);
  assert.equal(cross.requirements[0].scheduleConversion.confirmed,false);
  assert.equal(cross.config.batchBasis.confirmed,false);
  assert.equal(cross.requirements[0].reviewed,false);
  const archived = await service.archive(published.id,request({revision:published.revision,reason:'Retired'}));
  assert.equal(archived.status,'archived');
  assert.equal((await service.find(published.id)).requirements[0].approval.seconds,15);
  assert.ok((await service.audit(published.id)).some(event => event.evidence?.approved?.seconds === 15));
});

test('configuration routes guard both read and write operations before database work', async t => {
  const { service } = await fixture(t);
  const routes = new Map();
  const app = Object.fromEntries(['get','post','put'].map(method => [method,(path,fn) => routes.set(method + ':' + path,fn)]));
  service.register(app);
  for (const handler of routes.values()) {
    const response = { status(code) {this.code = code; return this;}, json(value) { this.result = value; } };
    await handler({ admin:false },response);
    assert.equal(response.code,403);
  }
});

test('grouped configuration persists separately, and a published forecast uses its approved piece rate', async t => {
  const { service, db } = await fixture(t);
  const draft = await service.create(1,request({mode:'blank'}));
  const confirmed = {
    ...requirement({name:"Counting (5's)",taskId:5,timingTaskId:5}), handledPieceLabor:true,
    taskBasis:basis('piece'), timingBasis:basis('piece'), timingConversion:null, scheduleConversion:conversion('unit',1),
    outputSource:'handled', outputBasis:basis('other: group'), outputConversion:conversion('group',5,'down'),
    packagingMaterials:[{name:'Label',basis:basis('piece'),conversion:conversion('ratio',1)}],
    labor:{method:'quantity'}
  };
  const partial = await service.save(draft.id,request({revision:1,config:setting(),requirements:[{...confirmed,handledPieceLabor:false}]}));
  const manual = {requirementId:confirmed.id,source:'manual',seconds:4,reason:'Fixture piece rate',estimate:true};
  await assert.rejects(service.approve(draft.id,request({...manual,revision:partial.revision})),/individual pieces handled/);
  let saved = await service.save(draft.id,request({revision:partial.revision,config:setting(),requirements:[confirmed]}));
  saved = await service.approve(draft.id,request({...manual,revision:saved.revision}));
  const approval = saved.requirements[0].approval;
  const changed = {...saved.requirements[0],outputConversion:{...saved.requirements[0].outputConversion,factor:10}};
  saved = await service.save(draft.id,request({revision:saved.revision,config:setting(),requirements:[changed]}));
  assert.deepEqual(saved.requirements[0].approval,approval);
  await assert.rejects(service.forecastPreview(draft.id,{batchQuantity:5000,apply:[]}),/Publish/);
  const published = await service.publish(draft.id,request({revision:saved.revision,reason:'Fixture process reviewed'}));
  const before = db.prepare('SELECT * FROM time_logs').all();
  const result = await service.forecastPreview(published.id,{batchQuantity:5000,apply:[]});
  assert.equal(result.totalLaborSeconds,20000);
  assert.equal(result.rows[0].laborQuantity,5000);
  assert.equal(result.rows[0].finishedOutputQuantity,500);
  assert.equal(result.rows[0].packagingMaterials[0].quantity,500);
  assert.deepEqual(db.prepare('SELECT * FROM time_logs').all(),before);
  assert.deepEqual((await service.find(published.id)).requirements[0].approval,approval);
});
