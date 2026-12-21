const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');const {once}=require('node:events');const {mkdtemp,rm}=require('node:fs/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');const {startFixture}=require('./application-shell.cjs');
(async()=>{const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});try{for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]){
 const dir=await mkdtemp('/private/tmp/mt-standard-');let fixture=await startFixture(dir,location,mode,{permanent:true});
 try{
  let admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850}}),worker=await browser.newContext({baseURL:fixture.baseURL});
  assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());assert.ok((await worker.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
  const api=async(path,data,method=data?'POST':'GET',client=admin.request)=>{const r=await client.fetch(path,{method,...(data?{data}:{})});assert.ok(r.ok(),await r.text());return r.json();};
  const root='/admin/production-requirements',catalog=await api(root),item=catalog.items.find(row=>row.name==='Daytime Focus Micro Pump');
  let draft=await api(root+'/items/'+item.id+'/versions',{mode:'standardized',requestId:randomUUID()});const route=root+'/versions/'+draft.id;
  const basis={unit:'piece',confirmed:true},rule={method:'unit',factor:1,rounding:'exact',confirmed:true};
  const requirements=draft.requirements.map(row=>({...row,disposition:['cooking','packaging','finalCountEnteredMetrc'].includes(row.processKey)?'included':'excluded',reviewed:true,reviewNote:'Reviewed fixture',taskBasis:basis,timingBasis:basis,outputBasis:basis,scheduleConversion:rule,outputConversion:rule,labor:{method:'quantity'},rateState:'unresolved',unresolvedReason:'Measurement pending',processDependencies:row.processKey==='packaging'?[{key:'cooking',waitHours:0}]:[]}));
  draft=await api(route,{revision:draft.revision,config:{...draft.config,batchQuantity:250,batchBasis:basis,effectiveDate:'2026-01-01',processConfirmed:true,processReview:'Reviewed applicable processes'},requirements,requestId:randomUUID()},'PUT');
  for(const row of draft.requirements.filter(row=>row.disposition==='included'))draft=await api(route+'/approve',{revision:draft.revision,requirementId:row.id,source:'manual',seconds:2,estimate:true,reason:'Fixture',requestId:randomUUID()});
  const profile=await api(route+'/publish',{revision:draft.revision,reason:'Reviewed standardized profile',requestId:randomUUID()});
  assert.equal(profile.requirements.length,6);
  const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
  const [day]=await api('/schedule?from='+today+'&to='+today);const payload=JSON.parse(day.tasks);const old=structuredClone(payload.batchHijnx[1]);payload.batchHijnx.push({item:item.name,units:'250',_newBatch:true});
  const saved=await api('/admin/schedule/'+today,{tasks:JSON.stringify(payload),base_revision:day.revision},'PUT');const current=JSON.parse(saved.tasks),batch=current.batchHijnx.at(-1);assert.deepEqual(current.batchHijnx[1],old);
  assert.equal(batch.processPlan.profileVersionId,profile.id);assert.equal(current.processingTasks.filter(row=>row.batch_id===batch.batch_id).length,3);
  const progressPath='/production-progress/'+batch.batch_id,initial=await api(progressPath,null,'GET',worker.request);assert.equal(initial.rows.length,3);assert.equal(initial.notApplicable.length,3);
  const [person]=await api('/production-labor/roster',null,'GET',worker.request);
  const page=await worker.newPage();await page.goto('/');await page.waitForLoadState('networkidle');
  const panel=page.locator('#productionTracking');await panel.locator('[data-employee]').selectOption(String(person.id));await panel.locator('[data-target]').selectOption(batch.batch_id);
  await panel.locator('summary').getByText('Production Checklist',{exact:true}).click();await panel.getByText(/Not Applicable.*Sealed/).waitFor();
  await panel.locator('summary').getByText(/Cooking.*Ready/).click();await panel.getByRole('button',{name:'Confirm Requirement Complete'}).click();
  await panel.locator('summary').getByText(/Cooking.*Completed/).waitFor();
  const completed=await api(progressPath,null,'GET',worker.request);assert.equal(completed.rows[0].status,'completed');
  const audit=await api('/admin/production-progress/'+batch.batch_id);assert.equal(audit.audit[0].location,location);
  if(mode==='split'){
    // Verify authoritative receipt survives a restart, including the case where
    // the local file-backed libSQL mirror and audit writer contend.
    await admin.close();await worker.close();const exited=once(fixture.child,'exit');fixture.child.kill();await exited;
    fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
    admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850}});worker=await browser.newContext({baseURL:fixture.baseURL});
    assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());assert.ok((await worker.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
    for(let attempt=0;attempt<20;attempt++){const status=await api('/admin/checklist-audit-status');if(status.pending===0)break;await new Promise(resolve=>setTimeout(resolve,250));}
    assert.equal((await api('/admin/checklist-audit-status')).pending,0);
    assert.equal((await api(progressPath,null,'GET',worker.request)).rows[0].status,'completed');
  }
  const snapshotPath='/admin/production-forecasts/batches/'+batch.batch_id,history=await api(snapshotPath);const forecast=await api(snapshotPath,{versionId:profile.id,previousId:null,batchState:history.batch.state,basis:'piece',apply:[],skip:[],purpose:'Standard fixture',requestId:randomUUID()});assert.equal(forecast.estimate.totalLaborSeconds,1500);
  assert.equal((await api(progressPath,null,'GET',worker.request)).rows[0].status,'completed');
  const transition='/admin/production-process-transition/'+old.batch_id;
  const preview=await api(transition+'/preview',{versionId:profile.id,mappings:{}});assert.equal(preview.conflicts.length,0);
  const request={versionId:profile.id,mappings:{},token:preview.token,confirmed:true,reviewer:'Synthetic Reviewer',reason:'Individual transition',requestId:randomUUID()};
  assert.equal((await api(transition+'/apply',request)).profileVersionId,profile.id);assert.equal((await api(transition+'/apply',request)).profileVersionId,profile.id);
  const receipts=await api(transition+'/history');assert.equal(receipts.length,1);assert.equal(receipts[0].requestId,request.requestId);
  const adminPage=await admin.newPage();await adminPage.goto('/admin.html#section=productionRequirements');await adminPage.waitForLoadState('networkidle');await adminPage.locator('#productionRequirementsPanel').getByText('Production Requirements',{exact:true}).waitFor();
  await admin.close();await worker.close();console.log(location+' '+mode+' standardized generation, N/A, employee receipt without forecast, forecast preservation and individual transition passed');
 }catch(error){console.error(fixture.getLog());throw error;}finally{const exited=once(fixture.child,'exit');fixture.child.kill();await exited;await rm(dir,{recursive:true,force:true});}
}}finally{await browser.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
