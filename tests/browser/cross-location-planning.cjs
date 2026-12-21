const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {DatabaseSync}=require('node:sqlite');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture,configureChecklist}=require('./application-shell.cjs');
const {fingerprint,key}=require('../../server/production-rate-catalog');
const {confirmedRateMappings}=require('../../server/production-rate-matching');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
 try{for(const [location,mode] of [['IL','primary'],['NY','split']]){
  const dir=await mkdtemp('/private/tmp/mt-planning-rates-'),peer=location==='IL'?'NY':'IL';
  const fixture=await startFixture(dir,location,mode,{permanent:true,extraEnv:{PRODUCTION_RATE_EXCHANGE_ENABLED:'true',PRODUCTION_RATE_PEER_URL:'http://127.0.0.1:9',
    PRODUCTION_RATE_INBOUND_TOKEN:'synthetic-inbound-credential-123456789',PRODUCTION_RATE_OUTBOUND_TOKEN:'synthetic-outbound-credential-123456789'}});
  try{
   const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850}});
   assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   const api=async(path,data)=>{const r=await admin.request.fetch(path,{method:data?'POST':'GET',data});assert.ok(r.ok(),await r.text());return r.json();};
   await configureChecklist(admin.request);
   const root='/admin/production-rate-matches',local=(await api(root)).local;
   const product=local.entries.find(row=>row.kind==='product'&&row.name==='Daytime Focus Micro Pump');
   const requirement=local.entries.find(row=>row.key===product.requirements[0]);const task=local.entries.find(row=>row.key===requirement.taskKey);
   const selected=[product,task,requirement],keys=new Map(selected.map(row=>[row.key,key(peer,row.kind,randomUUID())]));
   const entries=selected.map(row=>{const {revision,...value}=row;const mapped={...value,key:keys.get(row.key),productKey:keys.get(row.productKey)||null,taskKey:keys.get(row.taskKey)||null,requirements:row.requirements.map(id=>keys.get(id))};return {...mapped,revision:fingerprint(mapped)};});
   const db=new DatabaseSync(fixture.primary);const now=new Date().toISOString();
   try{db.prepare('INSERT INTO production_rate_peer_cache VALUES (?,?,?,?)').run('catalog',peer,now,JSON.stringify({location:peer,entries}));}finally{db.close();}
   for(const local of selected){const remote=entries.find(row=>row.kind===local.kind);await api(root+'/review',{kind:local.kind,action:'confirm',localKey:local.key,remoteKey:remote.key,localRevision:local.revision,remoteRevision:remote.revision,revision:0,reason:'Synthetic equivalence',requestId:randomUUID()});}
   const matches=await api(root),mapping=confirmedRateMappings(matches.local,matches.peer,matches.matches).find(row=>row.kind==='requirement');
   assert.ok(mapping.measurementEligible);
   const rates=[{identity:mapping.identity,origin:peer,source:'local_completed_batch',value:2,sample:{batchCount:2,quantity:500,personSeconds:1000,first:'2026-12-17',last:'2026-12-18'},calculatedAt:now,evidenceRevision:fingerprint('synthetic-evidence')}];
   const cache=new DatabaseSync(fixture.primary);try{cache.prepare('INSERT INTO production_rate_peer_cache VALUES (?,?,?,?)').run('rates',peer,now,JSON.stringify({location:peer,rates}));}finally{cache.close();}
   const review=await api('/admin/production-rate-review');assert.equal(review.pending,1);
   const entry=review.entries.find(row=>row.proposal);assert.equal(entry.effective.value,4);
   await api('/admin/production-rate-review/decision',{localKey:entry.localKey,action:'accept',token:entry.proposal.token,reviewer:'Synthetic Administrator',requestId:randomUUID()});
   const catalog=await api('/admin/item-task-management');const item=catalog.items.find(row=>row.name===product.name),taskRow=catalog.tasks.find(row=>row.name===task.name);
   assert.equal(catalog.planning_rates.find(row=>row.itemId===item.id&&row.taskId===taskRow.id).rate.label,'Approved '+peer+' replacement');
   const rate=await api('/admin/item-task-rate?'+new URLSearchParams({item:product.name,task:task.name}));assert.equal(rate.units_per_hour,1800);assert.equal(rate.rate_provenance.origin,peer);
   const readiness=await api('/admin/production-requirements/readiness-summary');assert.equal(readiness.products.find(row=>row.id===item.id).tasks[0].rateProvenance.origin,peer);
   const historyPath='/admin/production-forecasts/batches/64e690e0-64fc-4d51-9545-cda522edd7f8',history=await api(historyPath);
   const input={versionId:history.snapshots[0].profile_version_id,basis:'piece',batchQuantity:250,apply:[],skip:[],label:product.name};
   const preview=await api('/admin/card-forecasts/preview',input);assert.equal(preview.totalLaborSeconds,500);
   assert.equal(history.snapshots[0].estimate.totalLaborSeconds,1000);
   const revised=await api(historyPath,{...input,previousId:history.snapshots[0].id,batchState:history.batch.state,purpose:'Reviewed new rate',rateResolutionRevision:preview.rateResolutionRevision,requestId:randomUUID()});
   assert.equal(revised.estimate.rows[0].rateProvenance.origin,peer);
   const page=await admin.newPage();await page.goto('/admin.html#section=itemTasks');await page.waitForLoadState('networkidle');await page.locator('#adminAccessGate').waitFor({state:'hidden',timeout:10000}).catch(()=>{});await page.evaluate(()=>openProductionEstimate());
   await page.locator('#productionEstimateItem').selectOption(String(item.id));await page.locator('#productionEstimateQuantity').fill('250');
   // The estimator consumes the same resolved per-item task rate as calendar autofill.
   await page.locator('#productionEstimateResults').getByText('Approved '+peer+' replacement',{exact:true}).waitFor();
   const autofill=await page.evaluate(async({item,task})=>{
     document.getElementById('productionEstimateDialog').close();
     const row=document.createElement('div');row.innerHTML='<input class="schedule-task-units" value="250"><input class="schedule-task-item"><input class="schedule-task-input"><input class="schedule-task-hours"><small class="schedule-rate-source"></small>';
     row.querySelector('.schedule-task-item').value=item;row.querySelector('.schedule-task-input').value=task;document.body.append(row);
     const original=window.updateScheduleTaskRemaining;window.updateScheduleTaskRemaining=()=>{};
     try{await autoFillScheduleTaskHours(row);const result={hours:row.querySelector('.schedule-task-hours').value,source:row.querySelector('.schedule-rate-source').textContent};
       row.dataset.hoursOverridden='true';row.querySelector('.schedule-task-hours').value='9';await autoFillScheduleTaskHours(row,true);return {...result,manual:row.querySelector('.schedule-task-hours').value};}
     finally{window.updateScheduleTaskRemaining=original;row.remove();}
   },{item:product.name,task:task.name});
   assert.equal(autofill.hours,'0.14');assert.equal(autofill.source,'Approved '+peer+' replacement');assert.equal(autofill.manual,'9');
   const historical=await api('/admin/entries');assert.ok(Array.isArray(historical));assert.equal(historical.length,0);
   await admin.close();console.log(location+' '+mode+' approved remote provenance, catalog, readiness, calendar rate, estimator and immutable forecast revision passed');
  }finally{const exited=once(fixture.child,'exit');fixture.child.kill();await exited;await rm(dir,{recursive:true,force:true});}
 }}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
