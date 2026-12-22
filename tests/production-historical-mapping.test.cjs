const {test}=require('node:test');const assert=require('node:assert/strict');const {DatabaseSync}=require('node:sqlite');const {randomUUID}=require('node:crypto');
const {createHistoricalMapping,mappedLabor}=require('../server/production-historical-mapping');const {PROCESSES}=require('../server/standard-processes');const {SOURCE,rateFromApproval,resolveRate,eligibleOrigin}=require('../server/production-rate-resolution');const {estimateBatch}=require('../server/production-forecast');
const basis=unit=>({unit,confirmed:true});const rule=(method,factor,rounding='exact')=>({method,factor,rounding,confirmed:true});
function version(item){return {id:randomUUID(),item_id:item,version:1,revision:1,status:'draft',config:{standardized:true,batchQuantity:5000,batchBasis:basis('piece')},requirements:PROCESSES.map(row=>({id:randomUUID(),processKey:row.key,name:row.name,phase:row.phase,disposition:row.key==='packaging'?'included':'excluded',designation:'required',labor:{method:'fixed-batch'},taskBasis:basis('piece'),timingBasis:basis('piece'),outputBasis:basis('piece'),scheduleConversion:rule('unit',1),outputConversion:rule('unit',1),approval:null}))};}
async function fixture(t,location='IL'){
 const db=new DatabaseSync(':memory:');t.after(()=>db.close());db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT);INSERT INTO items VALUES(1,'A'),(2,'B');
 CREATE TABLE tasks(id INTEGER PRIMARY KEY,name TEXT,seconds_per_unit_alert_level REAL DEFAULT 0);INSERT INTO tasks(id,name) VALUES(1,'Bagging'),(2,'Exit Labeling'),(3,'Alternative');
 CREATE TABLE item_task_assignments(item_id INTEGER,task_id INTEGER);INSERT INTO item_task_assignments VALUES(1,1),(1,2),(1,3),(2,1);
 CREATE TABLE employee_choices(id INTEGER,name TEXT);INSERT INTO employee_choices VALUES(1,'Alex');CREATE TABLE employee_name_aliases(employee_id INTEGER,name TEXT);
 CREATE TABLE production_task_links(log_id INTEGER,employee_id INTEGER,session_id TEXT);CREATE TABLE production_labor_sessions(id TEXT,batch_id TEXT);
 CREATE TABLE time_logs(id INTEGER PRIMARY KEY,item_id INTEGER,task_id INTEGER,employee TEXT,work_date TEXT,start_time TEXT,end_time TEXT,duration_seconds REAL,quantity REAL,concern_dismissed_at TEXT,concern_notes TEXT);`);
 const insert=db.prepare('INSERT INTO time_logs VALUES (?,?,?,?,?,?,?,?,?,?,?)');
 insert.run(1,1,1,'Alex','2026-12-17','2026-12-17T08:00:00Z','2026-12-17T09:00:00Z',2000,1000,null,null);
 insert.run(2,1,1,'Alex','2026-12-17','2026-12-17T09:00:00Z','2026-12-17T10:00:00Z',6000,3000,null,null);
 insert.run(3,1,2,'Alex','2026-12-17','2026-12-17T10:00:00Z','2026-12-17T11:00:00Z',800,100,null,null);
 insert.run(4,2,1,'Alex','2026-12-18','2026-12-18T08:00:00Z','2026-12-18T09:00:00Z',500,100,null,null);
 const versions=[version(1),version(2)],params={location,allSql:async(sql,args=[])=>db.prepare(sql).all(...args),getSql:async(sql,args=[])=>db.prepare(sql).get(...args),runSql:async(sql,args=[])=>db.prepare(sql).run(...args),withTransaction:async fn=>{db.exec('BEGIN');try{const result=await fn(db);db.exec('COMMIT');return result;}catch(error){db.exec('ROLLBACK');throw error;}},findProfile:async id=>versions.find(row=>row.id===id),clock:()=>new Date('2026-12-21T18:00:00Z')};
 const service=createHistoricalMapping(params);await service.initialize();return {db,service,versions,params};
}
const payload=(v,taskId,extra={})=>({versionId:v.id,taskId,revision:0,status:'mapped',processKey:'packaging',timingBasis:basis(taskId===2?'bag':'piece'),conversion:taskId===2?rule('group',20,'up'):rule('unit',1),distinctLabor:true,reviewer:'Reviewer',reason:'Reviewed historical evidence',...extra});
async function save(service,item,body){const plan=await service.mappingPreview(item,body);return service.decide(item,{...body,confirmed:true,token:plan.token,requestId:randomUUID()});}
test('approved product-specific activities combine independently converted weighted rates and preserve originals',async t=>{
 const {db,service,versions,params}=await fixture(t),[v,b]=versions,req=v.requirements.find(row=>row.processKey==='packaging');const logs=db.prepare('SELECT * FROM time_logs').all();
 const before=await service.view(1,v.id);assert.equal(before.tasks.find(row=>row.id===1).sample.secondsPerUnit,2);assert.equal(before.tasks.find(row=>row.id===2).sample.secondsPerUnit,8);
 await save(service,1,payload(v,1));await save(service,1,payload(v,2));
 let result=await service.processPreview(v,req.id,5000);assert.equal(result.totalSeconds,null);assert.deepEqual(result.unmapped,['Alternative']);
 await save(service,1,payload(v,3,{status:'excluded'}));result=await service.processPreview(v,req.id,5000);
 assert.equal(result.totalSeconds,12000);assert.deepEqual(result.components.map(row=>[row.quantity,row.seconds]),[[5000,10000],[250,2000]]);
 const approval=await service.approval(v,req,{token:result.token,reviewer:'Reviewer'});assert.equal(approval.source,'mapped');
 assert.equal(mappedLabor(approval,5001,v.config.batchBasis).seconds,12010);
 req.approval={...approval,mode:'fixed-batch'};const forecast=estimateBatch(v,5000,[]);assert.equal(forecast.totalLaborSeconds,null);assert.match(forecast.rows[0].issues.join(),/Legacy historical timing/);assert.equal(forecast.rows[0].approvedRate,null);
 await assert.rejects(service.approval(v,{...req,approval:{source:'manual'}},{token:result.token,reviewer:'Reviewer'}),/takes precedence/);
 await save(service,2,payload(b,1));const other=await service.view(2,b.id);assert.equal(other.tasks[0].sample.secondsPerUnit,5);
 assert.equal((await service.view(1,v.id)).history.length,3);const isolated=createHistoricalMapping({...params,location:'NY'});assert.equal((await isolated.view(1,v.id)).history.length,0);
 assert.deepEqual(db.prepare('SELECT * FROM time_logs').all(),logs);
 const correction=payload(v,2,{revision:1,conversion:rule('group',25,'up')});await save(service,1,correction);
 assert.equal((await service.processPreview(v,req.id,5000)).totalSeconds,11600);
 await assert.rejects(service.approval(v,req,{token:result.token,reviewer:'Reviewer'}),/current complete/);
 assert.equal((await service.view(1,v.id)).history.length,4);
 assert.throws(()=>db.prepare('DELETE FROM production_historical_mapping_events').run(),/retained/);
});
test('ambiguous alternatives, stale samples, incompatible conversion and overlap block estimates',async t=>{
 const {db,service,versions}=await fixture(t),v=versions[0],req=v.requirements.find(row=>row.processKey==='packaging');
 await assert.rejects(service.mappingPreview(1,payload(v,2,{conversion:rule('unit',1)})),/matching bases/);
 await save(service,1,payload(v,1,{alternativeGroup:'Bagging method',alternativeMethod:'A'}));
 await assert.rejects(service.mappingPreview(1,payload(v,2,{alternativeGroup:'Bagging method',alternativeMethod:'B'})),/Mutually exclusive/);
 await save(service,1,payload(v,2));await save(service,1,payload(v,3,{status:'excluded'}));
 const original=await service.processPreview(v,req.id,5000);db.prepare('UPDATE time_logs SET duration_seconds=2100 WHERE id=1').run();
 const stale=await service.processPreview(v,req.id,5000);assert.equal(stale.totalSeconds,null);assert.match(stale.components[0].issues.join(),/changed/);
 await assert.rejects(service.approval(v,req,{token:original.token,reviewer:'Reviewer'}),/current complete/);
 await save(service,1,payload(v,1,{revision:1}));
 db.prepare("UPDATE time_logs SET start_time='2026-12-17T09:30:00Z' WHERE id=3").run();
 const overlap=await service.mappingPreview(1,payload(v,2,{revision:1}));assert.match(overlap.issues.join(),/overlapping/);
 await save(service,1,payload(v,2,{revision:1}));assert.equal((await service.processPreview(v,req.id,5000)).totalSeconds,null);
 await save(service,1,payload(v,2,{revision:2,status:'inactive'}));assert.match((await service.processPreview(v,req.id,5000)).unmapped.join(),/Exit Labeling/);
});
test('mapped estimates are protected local planning rates and individually replaceable, never exported as measured',()=>{
 const identity={productKey:'shared-product',taskKey:'shared-process',processScope:'scope',basis:'per-batch',unit:'piece',batchSize:{quantity:5000,unit:'piece'}};
 for(const location of ['IL','NY']){const peer=location==='IL'?'NY':'IL',mapped=rateFromApproval({source:'mapped',mode:'fixed-batch',seconds:12000},identity,location);
 const measured={source:SOURCE.completed,origin:peer,identity,value:10000,sample:{batchCount:2,quantity:10000,personSeconds:20000,first:'2026-12-17',last:'2026-12-18'},calculatedAt:'2026-12-21T18:00:00Z',evidenceRevision:'verified'};
 const result=resolveRate({location,identity,local:mapped,remote:measured,confirmedMatch:true});assert.equal(result.rate.value,12000);assert.equal(result.proposal.proposed.value,10000);
 assert.equal(resolveRate({location,identity,local:mapped,remote:{...measured,source:SOURCE.manual},confirmedMatch:true}).proposal,null);
 assert.equal(eligibleOrigin(mapped,location,identity),false);assert.equal(resolveRate({location,identity,local:mapped}).rate.source,SOURCE.mapped);}
});

test('mapping without observations or a declared reviewer persists independently of usable labor',async t=>{
 const {db,service,versions}=await fixture(t),v=versions[0],req=v.requirements.find(row=>row.processKey==='packaging');
 const base={versionId:v.id,processKey:'packaging',status:'mapped',revision:0,reason:'Reviewed task relationship'};
 await save(service,1,{...base,taskId:3});
 await save(service,1,{...base,taskId:1,distinctLabor:true,timingBasis:basis('piece')});
 await save(service,1,{...base,taskId:2,distinctLabor:true,timingBasis:basis('bag'),conversion:rule('group',20)});
 const preview=await service.processPreview(v,req.id,5000);
 assert.equal(preview.totalSeconds,null);assert.equal(preview.knownSeconds,12000);
 assert.deepEqual(preview.counts,{mapped:3,contributing:2,withoutTiming:1,needsMeasurement:0,otherUnresolved:0});
 assert.equal(preview.components.find(row=>row.taskId===3).seconds,null);
 assert.equal(preview.components.find(row=>row.taskId===1).seconds,10000);
 assert.equal((await service.view(1,v.id)).history[0].actor,'admin · shared administrator');
 await save(service,1,{...base,taskId:3,status:'excluded',revision:1});
 const complete=await service.processPreview(v,req.id,5000);
 assert.equal(complete.totalSeconds,12000);
 assert.equal((await service.approval(v,req,{token:complete.token})).reviewer,'Shared administrator');
 assert.equal(db.prepare('SELECT COUNT(*) n FROM time_logs').get().n,4);
});

test('unconfirmed suggested matching basis is excluded until explicit review, then contributes despite missing activity timing',async t=>{
 const {service,versions}=await fixture(t),v=versions[0],req=v.requirements.find(row=>row.processKey==='packaging');
 await save(service,1,payload(v,1,{timingBasis:{unit:'piece',confirmed:false},conversion:{...rule('unit',1),confirmed:false}}));
 await save(service,1,payload(v,2));await save(service,1,payload(v,3,{timingBasis:null,conversion:null}));
 const pending=await service.processPreview(v,req.id,5000);
 assert.deepEqual(pending.counts,{mapped:3,contributing:1,withoutTiming:1,needsMeasurement:1,otherUnresolved:0});
 assert.equal(pending.knownSeconds,2000);assert.equal(pending.totalSeconds,null);
 assert.equal(pending.components.find(row=>row.taskId===1).review.canConfirmMatching,true);
 await save(service,1,payload(v,1,{revision:1}));
 const reviewed=await service.processPreview(v,req.id,5000);
 assert.equal(reviewed.knownSeconds,12000);assert.equal(reviewed.totalSeconds,null);
 assert.deepEqual(reviewed.counts,{mapped:3,contributing:2,withoutTiming:1,needsMeasurement:0,otherUnresolved:0});
});

test('retired standardized forecast snapshots are recognized without altering historic snapshot content',()=>{
 const {usesRetiredStandardLabor}=require('../server/production-forecast-snapshots');
 const retired={batch:{processPlan:{}},estimate:{rows:[{processKey:'packaging',laborSeconds:700,approvedRate:{source:'mapped'},mappedContributions:[{seconds:700}]}]}};
 const original=structuredClone(retired);
 assert.equal(usesRetiredStandardLabor(retired),true);
 assert.deepEqual(retired,original);
 assert.equal(usesRetiredStandardLabor({batch:{processPlan:{}},estimate:{rows:[{processKey:'packaging',approvedRate:{source:'manual'}}]}}),false);
 assert.equal(usesRetiredStandardLabor({batch:{processPlan:{}},estimate:{rows:[{processKey:'packaging',rateProvenance:{source:SOURCE.acceptedRemote,originSource:SOURCE.completed}}]}}),false);
 assert.equal(usesRetiredStandardLabor({batch:{},estimate:{rows:[{approvedRate:{source:'exact'}}]}}),false);
});
