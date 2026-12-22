const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const express=require('express');
const {SOURCE}=require('../server/production-rate-resolution');
const {aggregateCompletedBatches,completedBatchSample,standardizedMeasurementScope}=require('../server/production-average-measurements');
const {createProductionRateExchange,exchangeConfig,checkedRate}=require('../server/production-rate-exchange');
const {createRateReview}=require('../server/production-rate-review');
const {requirementContract}=require('../server/production-rate-catalog');

const when='2026-12-18T18:00:00.000Z';
const A='synthetic-direction-a-credential-1234567890',B='synthetic-direction-b-credential-1234567890';
const unit={unit:'piece',confirmed:true};
const equal={method:'unit',factor:1,rounding:'exact',confirmed:true};
function profile() {return {batchQuantity:100,batchBasis:unit,processConfirmed:true,processReview:'reviewed'};}
function requirement(taskId) {return {id:randomUUID(),name:'Pack',taskId,timingTaskId:taskId,phase:'Packaging',
  designation:'required',disposition:'included',reviewed:true,taskBasis:unit,timingBasis:unit,outputBasis:unit,
  scheduleConversion:equal,outputConversion:equal,outputSource:'task',labor:{method:'quantity'},
  approval:{source:'manual',mode:'seconds-per-unit',basis:'piece',seconds:4,approvedAt:when,reason:'PRIVATE APPROVAL NOTE'}};
}
function store(location){
  const db=new DatabaseSync(':memory:');
  const item=location==='IL'?12:219,task=location==='IL'?3:88,version=randomUUID(),batch=randomUUID(),req=requirement(task);
  db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT,production_company TEXT,common_name TEXT,distru_name TEXT,alternate_names TEXT);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,name TEXT);
    CREATE TABLE item_metrc_names(item_id INTEGER,metrc_name TEXT);
    CREATE TABLE production_profile_versions(id TEXT PRIMARY KEY,item_id INTEGER,version INTEGER,status TEXT,effective_date TEXT,config_json TEXT,requirements_json TEXT);
    CREATE TABLE production_profile_events(version_id TEXT,action TEXT);
    CREATE TABLE production_forecast_snapshots(batch_id TEXT,item_id INTEGER,profile_version_id TEXT,revision INTEGER,snapshot_json TEXT);`);
  db.prepare('INSERT INTO items VALUES (?,?,?,?,?,?)').run(item,'Product '+location,'Hijnx','Shared Product','','Legacy Name');
  db.prepare('INSERT INTO tasks VALUES (?,?)').run(task,location==='IL'?'Packaging':'PACKAGING');
  db.prepare('INSERT INTO item_metrc_names VALUES (?,?)').run(item,'Shared METRC');
  db.prepare('INSERT INTO production_profile_versions VALUES (?,?,?,?,?,?,?)').run(version,item,1,'published','2026-12-01',JSON.stringify(profile()),JSON.stringify([req]));
  db.prepare('INSERT INTO production_forecast_snapshots VALUES (?,?,?,?,?)').run(batch,item,version,1,JSON.stringify({estimate:{scheduledBasis:'piece',rows:[{
    id:req.id,phase:'Packaging',taskId:task,approvedRate:{mode:'seconds-per-unit'},laborBasis:'piece',finishedOutputBasis:'piece',fixedLaborSeconds:0
  }]}}));
  let transactions=Promise.resolve();
  const params=({allSql:async(sql,args=[])=>db.prepare(sql).all(...args),
    getSql:async(sql,args=[])=>db.prepare(sql).get(...args),runSql:async(sql,args=[])=>db.prepare(sql).run(...args),
    withTransaction:fn=>{const operation=transactions.then(async()=>{db.exec('BEGIN');try{const result=await fn(db);db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}});transactions=operation.catch(()=>{});return operation;}});
  const outstanding={seconds:300,completedAverages:async input=>{
    assert.equal(input.localItemId,item);
    assert.ok(input.localScope);
    return {rate:aggregateCompletedBatches([{eligible:true,origin:location,identity:input.identity,localScope:input.localScope,
      batchId:batch,quantity:100,personSeconds:outstanding.seconds,sessionCount:2,reviewedTaskLogCount:0,outputRecordCount:1,
      completedDate:'2026-12-18',evidenceRevision:'verified-local-fixture-'+outstanding.seconds}],when)};
  }};
  return {db,item,task,version,req,params,outstanding};
}
async function endpoint(){
  const app=express();app.use(express.json());
  const server=app.listen(0,'127.0.0.1');await once(server,'listening');
  return {app,server,url:'http://127.0.0.1:'+server.address().port};
}
async function service(host,peer,location,data,clock){
  const env={PRODUCTION_RATE_EXCHANGE_ENABLED:'true',PRODUCTION_RATE_PEER_URL:peer.url,
    PRODUCTION_RATE_INBOUND_TOKEN:location==='IL'?A:B,PRODUCTION_RATE_OUTBOUND_TOKEN:location==='IL'?B:A};
  const instance=createProductionRateExchange({location,env,...data.params,outstanding:data.outstanding,clock,
    requireAdmin:(req,res)=>req.get('x-test-admin')==='yes'||(res.status(403).end(),false)});
  host.app.get('/internal/production-rates/v1/catalog',(req,res)=>instance.response(req,res,'catalog'));
  host.app.get('/internal/production-rates/v1/rates',(req,res)=>instance.response(req,res,'rates'));
  instance.register(host.app);await instance.initialize();
  const review=createRateReview({location,...data.params,exchange:instance,localMeasured:data.outstanding.localMeasured,clock,
    requireAdmin:(req,res)=>req.get('x-test-admin')==='yes'||(res.status(403).end(),false)});
  await review.initialize();review.register(host.app);instance.attachReview(review);instance.review=review;
  return instance;
}
const root='/admin/production-rate-matches';
async function call(host,path,body,expected=200,admin=true){
  const response=await fetch(host.url+root+path,{method:body?'POST':'GET',
    headers:{...(admin?{'x-test-admin':'yes'}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const raw=await response.text();assert.equal(response.status,expected,raw);
  return raw?JSON.parse(raw):null;
}
const pick=(view,side,kind)=>view[side].entries.find(r=>r.kind===kind);
function decision(view,kind,action='confirm',extra={}){
  const local=pick(view,'local',kind),remote=pick(view,'peer',kind);
  const prior=view.matches.find(row=>row.local_key===local.key&&row.remote_key===remote.key);
  return {action,kind,localKey:local.key,remoteKey:remote.key,localRevision:local.revision,remoteRevision:remote.revision,
    revision:prior?.revision||0,reason:'Individually reviewed fixture equivalence',requestId:randomUUID(),...extra};
}

test('exchange is disabled by default and production peer identity and credentials are constrained',()=>{
  assert.equal(exchangeConfig({},'IL').enabled,false);
  const env={NODE_ENV:'production',PRODUCTION_RATE_EXCHANGE_ENABLED:'true',PRODUCTION_RATE_PEER_URL:'https://manufacturing-tracker-ny.onrender.com',
    PRODUCTION_RATE_INBOUND_TOKEN:A,PRODUCTION_RATE_OUTBOUND_TOKEN:B};
  assert.equal(exchangeConfig(env,'IL').enabled,true);
  assert.equal(exchangeConfig(env,'NY').enabled,false);
  assert.equal(exchangeConfig({...env,PRODUCTION_RATE_OUTBOUND_TOKEN:A},'IL').enabled,false);
  assert.equal(exchangeConfig({...env,PRODUCTION_RATE_PEER_URL:'http://127.0.0.1:80'},'IL').enabled,false);
});

test('two independent stores exchange reviewed aggregate-only values, retain history, and recover from peer outages',async t=>{
  const il=store('IL'),ny=store('NY'),a=await endpoint(),b=await endpoint();
  let now=new Date(when);
  const clock=()=>now;
  t.after(()=>{il.db.close();ny.db.close();a.server.close();b.server.close();});
  const ilService=await service(a,b,'IL',il,clock),nyService=await service(b,a,'NY',ny,clock);
  assert.notEqual(il.item,ny.item);assert.notEqual(il.task,ny.task);
  const before=il.db.prepare('SELECT * FROM production_profile_versions').all();
  const forecasts=il.db.prepare('SELECT * FROM production_forecast_snapshots').all();
  assert.equal((await fetch(a.url+'/internal/production-rates/v1/catalog')).status,401);
  assert.equal((await fetch(a.url+'/internal/production-rates/v1/catalog',{headers:{authorization:'Bearer '+A,'x-production-rate-location':'IL'}})).status,401);
  assert.equal((await fetch(a.url+'/internal/production-rates/v1/catalog',{headers:{authorization:'Bearer '+B,'x-production-rate-location':'NY'}})).status,401);
  await call(a,'',undefined,403,false);
  await call(a,'/review',{action:'confirm'},403,false);
  await call(a,'/refresh',{kind:'catalog'});await call(b,'/refresh',{kind:'catalog'});
  let view=await call(a,'');
  assert.equal(view.matches.length,0);
  assert.ok(view.suggestions.some(row=>row.kind==='product'));
  assert.ok(view.suggestions.some(row=>row.kind==='task'));
  assert.notEqual(pick(view,'local','product').key,pick(view,'peer','product').key);
  assert.equal(JSON.stringify(view.peer).includes('PRIVATE APPROVAL NOTE'),false);
  await call(a,'/review',decision(view,'requirement'),400);
  const rejected=decision(view,'product','reject');
  const rejectResult=await call(a,'/review',rejected);
  const replay=await call(a,'/review',rejected);
  assert.deepEqual(rejectResult,replay);
  view=await call(a,'');
  await call(a,'/review',decision(view,'product'));
  await call(a,'/review',decision(await call(a,''),'task'));
  // A different reviewed conversion, labor basis or process cannot enter the confirmed rate map.
  const incompatible={...ny.req,outputConversion:{...equal,method:'group',factor:2}};
  ny.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify([incompatible]));
  await call(a,'/refresh',{kind:'catalog'});
  view=await call(a,'');
  await call(a,'/review',decision(view,'requirement'),400);
  ny.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify([ny.req]));
  await call(a,'/refresh',{kind:'catalog'});
  view=await call(a,'');
  await call(a,'/review',decision(view,'requirement'));
  for(const kind of ['product','task','requirement'])await call(b,'/review',decision(await call(b,''),kind));
  const left=(await call(a,'')).matches.find(row=>row.kind==='product');
  const right=(await call(b,'')).matches.find(row=>row.kind==='product');
  assert.equal(left.match_id,right.match_id);
  assert.equal((await call(a,'/history/'+left.match_id)).length,2);
  assert.equal((await ilService.matching.current()).length,3);
  await call(a,'/refresh',{kind:'rates'});await call(b,'/refresh',{kind:'rates'});
  const rates=await ilService.eligibleCachedRates();
  assert.ok(rates.some(rate=>rate.source===SOURCE.manual&&rate.origin==='NY'));
  assert.ok(rates.some(rate=>rate.source===SOURCE.completed&&rate.sample.batchCount===1));
  const remoteRate=rates.find(rate=>rate.source===SOURCE.completed);
  assert.throws(()=>checkedRate({...remoteRate,source:SOURCE.acceptedRemote},'NY'));
  assert.throws(()=>checkedRate({...remoteRate,source:SOURCE.remoteMeasured},'NY'));
  assert.equal(JSON.stringify(rates).includes('PRIVATE APPROVAL NOTE'),false);
  assert.equal(JSON.stringify(rates).includes(ny.version),false);
  assert.equal(JSON.stringify(rates).includes(ny.req.id),false);
  assert.equal(JSON.stringify(rates).includes('employee'),false);
  const cache=await ilService.matching.cache('rates');
  await new Promise(resolve=>b.server.close(resolve));
  await call(a,'/refresh',{kind:'rates'},503);
  assert.deepEqual(await ilService.matching.cache('rates'),cache);
  assert.equal((await ilService.eligibleCachedRates()).length,rates.length);
  assert.deepEqual(il.db.prepare('SELECT * FROM production_profile_versions').all(),before);
  assert.deepEqual(il.db.prepare('SELECT * FROM production_forecast_snapshots').all(),forecasts);
  now=new Date(Date.parse(when)+25*3600000);
  assert.equal((await ilService.eligibleCachedRates()).length,0);
  view=await call(a,'');
  assert.equal(view.cache.rates.fresh,false);
  const req=view.matches.find(row=>row.kind==='requirement');
  await call(a,'/review',{action:'deactivate',kind:'requirement',localKey:req.local_key,remoteKey:req.remote_key,
    revision:req.revision,reason:'Retire fixture relation',requestId:randomUUID()});
  assert.equal((await call(a,'/history/'+req.match_id)).length,2);
  assert.equal((await call(a,'')).matches.find(row=>row.kind==='requirement').status,'inactive');
});

test('incompatible quantity units, conversions and unconfirmed process definitions are distinguished',()=>{
  const req=requirement(1),config=profile(),contract=requirementContract(config,req);
  assert.equal(contract.ready,true);
  assert.equal(requirementContract(config,{...req,reviewed:false}).ready,false);
  assert.equal(requirementContract({...config,batchQuantity:200},req).processFingerprint===contract.processFingerprint,false);
  assert.notEqual(requirementContract(config,{...req,outputConversion:{...equal,method:'group',factor:2}}).processFingerprint,contract.processFingerprint);
  assert.equal(requirementContract(config,{...req,timingBasis:{unit:'bag',confirmed:true}}).ready,false);
});

test('correcting an ambiguous match preserves the prior decision and blocks stale reviews',async t=>{
  const il=store('IL'),ny=store('NY'),a=await endpoint(),b=await endpoint();
  t.after(()=>{il.db.close();ny.db.close();a.server.close();b.server.close();});
  const clock=()=>new Date(when);
  await service(a,b,'IL',il,clock);await service(b,a,'NY',ny,clock);
  await call(a,'/refresh',{kind:'catalog'});
  const first=await call(a,'/review',decision(await call(a,''),'product'));
  ny.db.prepare('INSERT INTO items VALUES (?,?,?,?,?,?)').run(999,'Alternate Product','Hijnx','Shared Product','','');
  await call(a,'/refresh',{kind:'catalog'});
  const view=await call(a,''),replacement=view.peer.entries.find(row=>row.name==='Alternate Product');
  const change=decision(view,'product','confirm',{remoteKey:replacement.key,remoteRevision:replacement.revision,revision:0});
  await call(a,'/review',change,409);
  const corrected=await call(a,'/review',{...change,action:'correct',requestId:randomUUID(),replaceId:first.id,replaceRevision:1});
  const matches=(await call(a,'')).matches;
  assert.equal(matches.find(row=>row.match_id===first.id).status,'inactive');
  assert.equal(matches.find(row=>row.match_id===corrected.id).status,'confirmed');
  assert.equal((await call(a,'/history/'+first.id)).length,2);
  await call(a,'/review',{...change,requestId:randomUUID()},409);
});

async function reviewCall(host,path='',body,expected=200,admin=true){
  const response=await fetch(host.url+'/admin/production-rate-review'+path,{method:body?'POST':'GET',
    headers:{...(admin?{'x-test-admin':'yes'}:{}),...(body?{'content-type':'application/json'}:{})},body:body?JSON.stringify(body):undefined});
  const raw=await response.text();assert.equal(response.status,expected,raw);return raw?JSON.parse(raw):null;
}
const reviewDecision=(entry,action)=>({localKey:entry.localKey,action,reviewer:'Synthetic Administrator',token:action==='restore'?entry.restoreToken:entry.proposal.token,requestId:randomUUID()});
test('Phase 3 individual decisions, fallback, evidence changes, restoration and outages in both directions',async t=>{
  const il=store('IL'),ny=store('NY'),a=await endpoint(),b=await endpoint();
  let now=new Date(when);const clock=()=>now;
  t.after(()=>{il.db.close();ny.db.close();a.server.close();b.server.close();});
  const left=await service(a,b,'IL',il,clock),right=await service(b,a,'NY',ny,clock);
  for(const host of [a,b])await call(host,'/refresh',{kind:'catalog'});
  for(const host of [a,b])for(const kind of ['product','task','requirement'])await call(host,'/review',decision(await call(host,''),kind));
  for(const host of [a,b])await call(host,'/refresh',{kind:'rates'});
  for(const [host,service,local,peer] of [[a,left,il,ny],[b,right,ny,il]]){
    const before=local.db.prepare('SELECT * FROM production_profile_versions').all(),snapshots=local.db.prepare('SELECT * FROM production_forecast_snapshots').all();
    await reviewCall(host,'',undefined,403,false);
    let view=await reviewCall(host),row=view.entries[0];assert.equal(view.pending,1);
    assert.equal(row.effective.value,4);assert.equal(row.proposal.proposed.value,3);
    const missing=await service.review.resolve({identity:row.identity,localKey:row.localKey,local:null});
    assert.equal(missing.rate.source,SOURCE.remoteMeasured);
    assert.equal((await service.review.resolve({identity:row.identity,localKey:row.localKey,local:{...row.original,source:SOURCE.historical}})).rate.value,4);
    assert.equal((await service.review.resolve({identity:row.identity,localKey:row.localKey,local:{state:'zero',value:0}})).state,'zero');
    assert.equal((await service.review.resolve({identity:row.identity,localKey:row.localKey,local:{state:'excluded'}})).state,'excluded');
    const defer=reviewDecision(row,'defer');await reviewCall(host,'/decision',defer,403,false);
    await reviewCall(host,'/decision',defer);row=(await reviewCall(host)).entries[0];assert.equal(row.proposal.deferred,true);
    const stale=reviewDecision(row,'accept');await reviewCall(host,'/decision',reviewDecision(row,'retain'));
    assert.equal((await reviewCall(host)).pending,0);await reviewCall(host,'/decision',stale,409);
    await call(host,'/refresh',{kind:'rates'});assert.equal((await reviewCall(host)).pending,0);
    peer.outstanding.seconds=250;await call(host,'/refresh',{kind:'rates'});
    row=(await reviewCall(host)).entries[0];assert.equal(row.proposal.proposed.value,2.5);
    const accept=reviewDecision(row,'accept'),receipt=await reviewCall(host,'/decision',accept);
    assert.deepEqual(await reviewCall(host,'/decision',accept),receipt);
    row=(await reviewCall(host)).entries[0];assert.equal(row.effective.source,SOURCE.acceptedRemote);assert.equal(row.effective.value,2.5);
    assert.equal((await service.exportRates()).rates.some(rate=>rate.source===SOURCE.manual),false);
    assert.equal((await service.review.resolve({identity:row.identity,localKey:row.localKey,local:row.original})).rate.value,2.5);
    peer.outstanding.seconds=200;await call(host,'/refresh',{kind:'rates'});
    row=(await reviewCall(host)).entries[0];assert.equal(row.effective.value,2.5);assert.equal(row.proposal.proposed.value,2);
    const staleEvidence=reviewDecision(row,'accept');peer.outstanding.seconds=175;await call(host,'/refresh',{kind:'rates'});
    await reviewCall(host,'/decision',staleEvidence,409);
    row=(await reviewCall(host)).entries[0];const restore=reviewDecision(row,'restore');await reviewCall(host,'/decision',restore);
    assert.equal((await reviewCall(host)).entries[0].effective.value,4);
    assert.equal((await reviewCall(host)).history.length,4);
    assert.deepEqual(local.db.prepare('SELECT * FROM production_profile_versions').all(),before);
    assert.deepEqual(local.db.prepare('SELECT * FROM production_forecast_snapshots').all(),snapshots);
    // Reset peer's synthetic evidence for the other direction.
    peer.outstanding.seconds=300;
  }
  await call(a,'/refresh',{kind:'rates'});let row=(await reviewCall(a)).entries[0];
  ny.outstanding.seconds=125;await call(a,'/refresh',{kind:'rates'});row=(await reviewCall(a)).entries[0];
  await reviewCall(a,'/decision',reviewDecision(row,'accept'));
  const match=(await call(a,'')).matches.find(row=>row.kind==='requirement');
  await call(a,'/review',{action:'deactivate',kind:'requirement',localKey:match.local_key,remoteKey:match.remote_key,
    revision:match.revision,reason:'Deactivate reviewed relationship',requestId:randomUUID()});
  const deactivated=(await reviewCall(a)).entries[0];assert.equal(deactivated.effective.value,1.25);assert.equal(deactivated.proposal,null);
  await new Promise(resolve=>b.server.close(resolve));await call(a,'/refresh',{kind:'rates'},503);
  now=new Date(Date.parse(when)+25*3600000);
  row=(await reviewCall(a)).entries[0];assert.equal(row.effective.value,1.25);assert.equal(row.proposal,null);
  assert.equal((await left.review.resolve({identity:row.identity,localKey:row.localKey,local:null})).state,'missing');
  assert.equal((await left.review.resolve({identity:row.identity,localKey:row.localKey,local:row.original})).rate.value,1.25);
  await reviewCall(a,'/decision',reviewDecision(row,'restore'));assert.equal((await reviewCall(a)).pending,0);
});

test('manual-only borrowing, stale local approval and durable decisions are isolated from local profile history',async t=>{
  const il=store('IL'),ny=store('NY'),a=await endpoint(),b=await endpoint(),clock=()=>new Date(when);
  t.after(()=>{il.db.close();ny.db.close();a.server.close();b.server.close();});
  const left=await service(a,b,'IL',il,clock);await service(b,a,'NY',ny,clock);
  for(const host of [a,b])await call(host,'/refresh',{kind:'catalog'});
  for(const host of [a,b])for(const kind of ['product','task','requirement'])await call(host,'/review',decision(await call(host,''),kind));
  await call(a,'/refresh',{kind:'rates'});let row=(await reviewCall(a)).entries[0];
  const old=reviewDecision(row,'accept');
  il.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify([{...il.req,approval:{...il.req.approval,seconds:6}}]));
  await reviewCall(a,'/decision',old,409);
  row=(await reviewCall(a)).entries[0];assert.equal(row.effective.value,6);
  const receipt=await reviewCall(a,'/decision',reviewDecision(row,'accept'));
  const reloaded=createRateReview({location:'IL',...il.params,exchange:left,clock});await reloaded.initialize();
  assert.equal((await reloaded.view()).entries[0].accepted,receipt.id);
  assert.equal((await reloaded.view()).entries[0].effective.value,3);
  const isolated=createRateReview({location:'NY',...il.params,exchange:left,clock});
  assert.equal((await isolated.view()).history.length,0);
  il.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify([{...il.req,approval:null}]));
  ny.db.prepare('DELETE FROM production_forecast_snapshots').run();
  await call(a,'/refresh',{kind:'rates'});row=(await reviewCall(a)).entries[0];
  assert.equal(row.effective.source,SOURCE.remoteManual);assert.equal(row.proposal,null);
  il.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify([il.req]));
  row=(await reviewCall(a)).entries[0];assert.equal(row.effective.value,4);assert.equal(row.proposal,null);
  assert.equal((await reviewCall(a)).history.length,1);
});

test('planning consumers use one reviewed origin in both directions, retain local approvals and expire borrowed forecasts',async t=>{
  const {createPlanningRates}=require('../server/production-planning-rates');
  const {estimateBatch}=require('../server/production-forecast');
  const il=store('IL'),ny=store('NY'),a=await endpoint(),b=await endpoint();
  let now=new Date(when);const clock=()=>now;
  t.after(()=>{il.db.close();ny.db.close();a.server.close();b.server.close();});
  const left=await service(a,b,'IL',il,clock),right=await service(b,a,'NY',ny,clock);
  for(const host of [a,b])await call(host,'/refresh',{kind:'catalog'});
  for(const host of [a,b])for(const kind of ['product','task','requirement'])await call(host,'/review',decision(await call(host,''),kind));
  for(const host of [a,b])await call(host,'/refresh',{kind:'rates'});
  for(const [location,local,instance] of [['IL',il,left],['NY',ny,right]]){
    const planner=createPlanningRates({location,review:instance.review});
    const version=()=>({id:local.version,item_id:local.item,version:1,config:profile(),requirements:JSON.parse(local.db.prepare('SELECT requirements_json FROM production_profile_versions').get().requirements_json)});
    let context=await planner.context(),resolved=planner.resolveVersion(version(),context,100);
    assert.equal(estimateBatch(resolved,100,[]).totalLaborSeconds,400);
    assert.equal(planner.legacyRates(version(),context).get(local.task).source,SOURCE.manual);
    local.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify([{...local.req,approval:null}]));
    context=await planner.context();resolved=planner.resolveVersion(version(),context,100);
    const estimate=estimateBatch(resolved,100,[]);
    assert.equal(estimate.totalLaborSeconds,300);assert.equal(estimate.rows[0].rateProvenance.source,SOURCE.remoteMeasured);
    assert.equal(planner.legacyRates(version(),context).get(local.task).value,3);
    assert.ok(planner.reviewRevision(estimate));
    assert.equal(planner.resolveVersion({...version(),id:randomUUID()},context,100).requirements[0].approval,null);
    // Historical calculation inputs remain untouched, even though planning has a usable value.
    assert.equal(version().requirements[0].approval,null);
    assert.equal(planner.legacyRates({...version(),requirements:[{...version().requirements[0],designation:'optional'}]},context).size,0);
  }
  now=new Date(Date.parse(when)+25*3600000);
  for(const [location,local,instance] of [['IL',il,left],['NY',ny,right]]){
    const planner=createPlanningRates({location,review:instance.review});const version={id:local.version,item_id:local.item,version:1,config:profile(),requirements:[{...local.req,approval:null}]};
    assert.equal(estimateBatch(planner.resolveVersion(version,await planner.context(),100),100,[]).totalLaborSeconds,null);
  }
});

function standardize(data,req){
  const {PROCESSES}=require('../server/standard-processes');
  const config={...profile(),standardized:true};
  const requirements=PROCESSES.map(process=>process.key===req.processKey?{...req,name:process.name,phase:process.phase}:
    {...requirement(null),id:randomUUID(),name:process.name,phase:process.phase,processKey:process.key,disposition:'excluded',approval:null,processDependencies:[],schedulingNote:''});
  const plan={profileVersionId:data.version,itemId:data.item,processes:requirements.map(row=>({id:row.id,key:row.processKey,applicable:row.disposition==='included',batchTaskId:row.disposition==='included'?randomUUID():null}))};
  data.db.prepare('UPDATE production_profile_versions SET config_json=?,requirements_json=?').run(JSON.stringify(config),JSON.stringify(requirements));
  data.db.prepare('DELETE FROM production_forecast_snapshots').run();
  const batchId=randomUUID();
  data.outstanding.standardizedBatches=async()=>[{id:batchId,processPlan:plan}];
  return {config,requirements,plan,batchId};
}

test('retired standardized historical estimates allow compatible verified remote fallback without altering original approvals',async t=>{
  const il=store('IL'),ny=store('NY'),a=await endpoint(),b=await endpoint(),clock=()=>new Date(when);
  t.after(()=>{il.db.close();ny.db.close();a.server.close();b.server.close();});
  for(const [site,data] of [['IL',il],['NY',ny]]){
    const req={...data.req,processKey:'packaging',processDependencies:[],schedulingNote:'',taskId:null,timingTaskId:null,labor:{method:'fixed-batch'},
      approval:{...data.req.approval,source:site==='IL'?'mapped':'manual',mode:'fixed-batch',basis:null,seconds:400,evidenceRevision:'mapping-v1'}};
    standardize(data,req);
  }
  const left=await service(a,b,'IL',il,clock),right=await service(b,a,'NY',ny,clock);
  for(const host of [a,b])await call(host,'/refresh',{kind:'catalog'});
  for(const host of [a,b])for(const kind of ['product','requirement'])await call(host,'/review',decision(await call(host,''),kind));
  assert.equal((await left.exportRates()).rates.some(row=>row.source===SOURCE.mapped),false);
  await call(a,'/refresh',{kind:'rates'});
  let row=(await reviewCall(a)).entries[0];assert.equal(row.effective.source,SOURCE.remoteMeasured);assert.equal(row.effective.value,300);
  assert.equal(row.proposal,null);
  // Recreate a previously approved measured replacement on the original mapped
  // baseline to prove the new source policy does not revoke historical approval.
  const acceptedId=randomUUID(),proposed={...row.effective,source:SOURCE.completed};
  const accepted={...row.effective,source:SOURCE.acceptedRemote,originSource:SOURCE.completed,approval:{decisionId:acceptedId,approvedAt:when,evidenceRevision:row.effective.evidenceRevision}};
  il.db.prepare('INSERT INTO production_rate_review_events VALUES (?,?,?,?,?,?,?,?,?,?,?)').run(
    acceptedId,'IL',row.localKey,row.baseline,'historical-approved-proposal','accept','synthetic reviewer',when,randomUUID(),'archived-request',
    JSON.stringify({identity:row.identity,original:{source:SOURCE.mapped,value:400,origin:'IL'},proposed,effective:accepted}));
  row=(await reviewCall(a)).entries[0];assert.equal(row.effective.source,SOURCE.acceptedRemote);assert.equal(row.effective.value,300);
  ny.outstanding.seconds=250;await call(a,'/refresh',{kind:'rates'});row=(await reviewCall(a)).entries[0];assert.equal(row.effective.value,300);assert.equal(row.proposal.proposed.value,250);
  await reviewCall(a,'/decision',reviewDecision(row,'restore'));row=(await reviewCall(a)).entries[0];assert.equal(row.effective.source,SOURCE.remoteMeasured);assert.equal(row.effective.value,250);
  assert.equal(row.original.state,'missing');
  const stored=JSON.parse(il.db.prepare('SELECT requirements_json FROM production_profile_versions').get().requirements_json);
  assert.equal(stored.find(req=>req.processKey==='packaging').approval.source,'mapped');
  assert.ok((await right.exportRates()).rates.some(row=>row.source===SOURCE.manual));
});

test('standardized compatibility and real measured evidence without snapshots, protected local values and concurrent decisions',async t=>{
  const il=store('IL'),ny=store('NY'),a=await endpoint(),b=await endpoint(),clock=()=>new Date(when);
  t.after(()=>{il.db.close();ny.db.close();a.server.close();b.server.close();});
  const {createHash}=require('node:crypto');
  const {processScope}=require('../server/standard-processes');
  const fixture=(location,data)=>{
    const req={...data.req,processKey:'packaging',processDependencies:[],schedulingNote:'',taskId:null,timingTaskId:null,approval:location==='IL'?data.req.approval:null};
    const {config,requirements,plan,batchId}=standardize(data,req);
    const process=plan.processes.find(row=>row.applicable),scope=processScope(data.version,process,100);
    const batch={id:batchId,itemId:data.item,quantity:100,profileVersionId:data.version,processPlan:plan,requirements:[{id:process.id,processKey:process.key,status:'completed',measurementScope:scope}]};
    const outputRow=(task,kind)=>({id:randomUUID(),batch_id:batchId,item_id:data.item,batch_task_id:task,phase:null,basis:'piece',kind,quantity:100,revision:1,effective_at:when,recorded_at:when});
    const detail={batch,measurementProfile:{id:data.version,item_id:data.item,config,requirements},progress:{batchId,classification:'completed',confirmed:{completedAt:when}},history:[],actual:{finalized:null,open:0,pending:0,unlinked:0},output:{available:true,planned:100,basis:'piece',history:[outputRow(null,'plan'),outputRow(null,'accepted'),outputRow(process.batchTaskId,'accepted')]}};
    data.outstanding.valid=location==='NY';
    data.outstanding.completedAverages=async input=>{
      detail.checklistConfirmations=data.outstanding.valid?[{laborEntries:[{id:process.id,scope,basis:'person-hours',seconds:data.outstanding.seconds,sessionFingerprint:createHash('sha256').update('[]').digest('hex')}]}]:[];
      const sample=completedBatchSample({...input,detail,sessions:[]});
      return {rate:aggregateCompletedBatches([sample],when),excluded:sample.eligible?[]:[sample.reason]};
    };
    data.outstanding.localMeasured=async(record,identity)=> (await data.outstanding.completedAverages({location,identity,localItemId:data.item,
      localScope:standardizedMeasurementScope(plan,'piece'),requirementId:record.localId})).rate;
    return {req,requirements,config,plan};
  };
  const local=fixture('IL',il),remote=fixture('NY',ny);
  const left=await service(a,b,'IL',il,clock),right=await service(b,a,'NY',ny,clock);
  for(const host of [a,b])await call(host,'/refresh',{kind:'catalog'});
  for(const host of [a,b])await call(host,'/review',decision(await call(host,''),'product'));
  // Same product, incompatible standardized process identity must remain blocked.
  const changed=remote.requirements.map(row=>row.processKey==='packaging'?{...row,outputConversion:{...equal,method:'group',factor:2}}:row);
  ny.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify(changed));
  await call(a,'/refresh',{kind:'catalog'});
  await call(a,'/review',decision(await call(a,''),'requirement'),400);
  ny.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify(remote.requirements));
  await call(a,'/refresh',{kind:'catalog'});
  for(const host of [a,b])await call(host,'/review',decision(await call(host,''),'requirement'));
  for(const host of [a,b])await call(host,'/refresh',{kind:'rates'});
  let row=(await reviewCall(a)).entries[0];
  assert.equal(row.effective.source,SOURCE.manual);assert.equal(row.proposal.proposed.value,3);
  assert.equal((await reviewCall(b)).entries[0].effective.source,SOURCE.completed);
  assert.equal(ny.db.prepare('SELECT COUNT(*) n FROM production_forecast_snapshots').get().n,0);
  assert.ok((await right.exportRates()).rates.some(rate=>rate.source===SOURCE.completed));
  // Two different decisions race against one proposal. Exactly one wins.
  const accepts=reviewDecision(row,'accept'),retains=reviewDecision(row,'retain');
  const send=body=>fetch(a.url+'/admin/production-rate-review/decision',{method:'POST',headers:{'x-test-admin':'yes','content-type':'application/json'},body:JSON.stringify(body)});
  const outcomes=await Promise.all([send(accepts),send(retains)]);
  assert.deepEqual(outcomes.map(r=>r.status).sort(),[200,409]);
  const success=outcomes[0].ok?accepts:retains;
  const repeated=await send(success);assert.equal(repeated.status,200);
  row=(await reviewCall(a)).entries[0];
  if(row.accepted)await reviewCall(a,'/decision',reviewDecision(row,'restore'));
  ny.outstanding.seconds=250;await call(a,'/refresh',{kind:'rates'});
  row=(await reviewCall(a)).entries[0];assert.equal(row.proposal.proposed.value,2.5);
  await reviewCall(a,'/decision',reviewDecision(row,'accept'));
  ny.outstanding.valid=false;await call(a,'/refresh',{kind:'rates'});
  row=(await reviewCall(a)).entries[0];assert.equal(row.effective.value,2.5);assert.equal(row.proposal,null);
  await reviewCall(a,'/decision',reviewDecision(row,'restore'));
  il.db.prepare('UPDATE production_profile_versions SET requirements_json=?').run(JSON.stringify(local.requirements.map(req=>({...req,approval:null}))));
  ny.outstanding.valid=true;await call(a,'/refresh',{kind:'rates'});
  assert.equal((await reviewCall(a)).entries[0].effective.source,SOURCE.remoteMeasured);
  il.outstanding.valid=true;
  assert.equal((await reviewCall(a)).entries[0].effective.source,SOURCE.completed);
  assert.ok((await left.exportRates()).rates.every(rate=>rate.origin==='IL'&&rate.source===SOURCE.completed));
});
