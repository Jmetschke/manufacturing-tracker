const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const express=require('express');
const {SOURCE}=require('../server/production-rate-resolution');
const {aggregateCompletedBatches}=require('../server/production-average-measurements');
const {createProductionRateExchange,exchangeConfig,checkedRate}=require('../server/production-rate-exchange');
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
  const params=({allSql:async(sql,args=[])=>db.prepare(sql).all(...args),
    getSql:async(sql,args=[])=>db.prepare(sql).get(...args),runSql:async(sql,args=[])=>db.prepare(sql).run(...args),
    withTransaction:async fn=>{db.exec('BEGIN');try{const result=await fn(db);db.exec('COMMIT');return result;}catch(e){db.exec('ROLLBACK');throw e;}}});
  const outstanding={completedAverages:async input=>{
    assert.equal(input.localItemId,item);
    assert.ok(input.localScope);
    return {rate:aggregateCompletedBatches([{eligible:true,origin:location,identity:input.identity,localScope:input.localScope,
      batchId:batch,quantity:100,personSeconds:300,sessionCount:2,reviewedTaskLogCount:0,outputRecordCount:1,
      completedDate:'2026-12-18',evidenceRevision:'verified-local-fixture'}],when)};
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
