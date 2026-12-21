const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');const {once}=require('node:events');const {mkdtemp,rm}=require('node:fs/promises');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');const {startFixture}=require('./application-shell.cjs');
(async()=>{const browser=await (process.env.BROWSER_ENGINE==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));try{for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]){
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
  for(const row of draft.requirements.filter(row=>row.disposition==='included'&&row.processKey!=='cooking'))draft=await api(route+'/approve',{revision:draft.revision,requirementId:row.id,source:'manual',seconds:2,estimate:true,reason:'Fixture',requestId:randomUUID()});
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
  const reconcilePath='/admin/outstanding-production/batches/'+batch.batch_id+'/reconcile-completion';
  const review=await api('/admin/production-progress/'+batch.batch_id);
  const requestBody={requestId:randomUUID(),calendarRevision:review.calendarRevision,reviewer:'Synthetic administrator',measurementBasis:'person-hours',metrcConfirmed:true,entries:review.rows.map(row=>({id:row.id,completed:true,hours:null,mode:'total'}))};
  const [reconciled,duplicate]=await Promise.all([api(reconcilePath,requestBody),api(reconcilePath,requestBody)]);
  assert.equal(reconciled.checklistConfirmations.filter(row=>row.operationId===requestBody.requestId).length,1);
  assert.equal(duplicate.checklistConfirmations.filter(row=>row.operationId===requestBody.requestId).length,1);
  assert.equal(reconciled.progress.classification,'completed');
  const queue=await api('/admin/incomplete-data-batches');
  assert.ok(queue.some(row=>row.id===batch.batch_id));
  const queuePage=await admin.newPage();queuePage.on('pageerror',error=>console.error('Queue browser error',error.message));await queuePage.goto('/admin.html#section=incompleteDataBatches');
  await queuePage.waitForLoadState('networkidle');
  try{await queuePage.locator('#incompleteDataBatchesPanel').getByText(batch.batch_id,{exact:false}).waitFor();}
  catch(error){console.error('Queue page',queuePage.url(),await queuePage.locator('#incompleteDataBatchesPanel').textContent(),await queuePage.evaluate(async()=>({active:document.querySelector('.admin-panel.active')?.id,launch:await Promise.race([window.productionTrackerLaunchReady?.then(()=>true),new Promise(resolve=>setTimeout(()=>resolve(false),500))]),message:document.getElementById('message')?.textContent})));throw error;}
  await queuePage.locator('#incompleteDataBatchesPanel').getByText('Edit completion and actual labor',{exact:true}).click();
  await queuePage.locator('#incompleteDataBatchesPanel').getByRole('button',{name:'Complete All',exact:true}).waitFor();
  await queuePage.close();
  const currentReview=await api('/admin/production-progress/'+batch.batch_id);
  await api(reconcilePath,{...requestBody,requestId:randomUUID(),calendarRevision:currentReview.calendarRevision,entries:currentReview.rows.map(row=>({id:row.id,completed:true,hours:1,mode:'total'}))});
  await api('/admin/production-output/'+batch.batch_id,{request_id:randomUUID(),kind:'plan',planned:250,basis:'piece',reason:'Synthetic output basis'});
  await api('/admin/production-output/'+batch.batch_id,{request_id:randomUUID(),kind:'accepted',quantity:250,basis:'piece'});
  await api('/admin/production-output/'+batch.batch_id,{request_id:randomUUID(),kind:'accepted',quantity:250,basis:'piece',batch_task_id:batch.processPlan.processes.find(row=>row.key==='cooking').batchTaskId});
  const verified=await api('/admin/outstanding-production/batches/'+batch.batch_id);
  assert.equal(verified.measurementEligibility.eligible,true,JSON.stringify(verified.measurementEligibility.reasons));
  assert.ok(!(await api('/admin/incomplete-data-batches')).some(row=>row.id===batch.batch_id));
  const snapshotPath='/admin/production-forecasts/batches/'+batch.batch_id,history=await api(snapshotPath);const calculated=await api(route+'/forecast-preview',{batchQuantity:250,apply:[],skip:[]});const forecast=await api(snapshotPath,{rateResolutionRevision:calculated.rateResolutionRevision,versionId:profile.id,previousId:null,batchState:history.batch.state,basis:'piece',apply:[],skip:[],purpose:'Standard fixture',requestId:randomUUID()});assert.equal(forecast.estimate.totalLaborSeconds,4600);
  assert.equal(forecast.estimate.rows.find(row=>row.processKey==='cooking').rateProvenance.source,'local_completed_batch');
  assert.equal((await api(progressPath,null,'GET',worker.request)).rows[0].status,'completed');
  const reopen=await api('/admin/production-progress/'+batch.batch_id);
  const correction={...requestBody,requestId:randomUUID(),calendarRevision:reopen.calendarRevision,reason:'Synthetic correction',entries:[{id:review.rows[1].id,completed:false,hours:2,mode:'total'}]};
  const rival={...correction,requestId:randomUUID(),entries:[{...correction.entries[0],hours:3}]};
  const responses=await Promise.all([admin.request.post(reconcilePath,{data:correction}),admin.request.post(reconcilePath,{data:rival})]);
  assert.deepEqual(responses.map(response=>response.status()).sort(),[200,409]);
  const reopened=await responses.find(response=>response.ok()).json();
  assert.equal(reopened.batch.requirements.find(row=>row.id===review.rows[1].id).status,'ready');
  assert.deepEqual((await api(snapshotPath)).snapshots[0].estimate,forecast.estimate);
  const invalidated=await api(route+'/forecast-preview',{batchQuantity:250,apply:[],skip:[]});
  assert.equal(invalidated.rows.find(row=>row.processKey==='cooking').laborSeconds,null);
  await api('/admin/production-output/'+batch.batch_id,{request_id:randomUUID(),kind:'accepted',quantity:100,basis:'piece',batch_task_id:batch.processPlan.processes.find(row=>row.key==='packaging').batchTaskId});
  const availabilityPath='/admin/production-capacity/availability';
  const scheduleRequest={kind:'weekly',date:today,employeeIds:[person.id],payload:Array.from({length:7},()=>({shifts:[{start:'08:00',end:'16:00'}]}))};
  const availabilityPlan=await api(availabilityPath+'/preview',scheduleRequest);
  await api(availabilityPath,{...scheduleRequest,requestId:randomUUID(),token:availabilityPlan.token,confirmed:true});
  const horizon=new Date(Date.parse(today)+6*86400000).toISOString().slice(0,10);
  const beforeWorkload=await api('/schedule?from='+today+'&to='+today);
  const workloadPath='/admin/outstanding-production/workload?'+new URLSearchParams({from:today,to:horizon,batch:batch.batch_id});
  const workload=await api(workloadPath);
  const packaging=workload.rows.find(row=>row.processKey==='packaging');
  assert.ok(Math.abs(packaging.hours-300/3600)<1e-8);
  assert.equal(workload.rows.find(row=>row.processKey==='cooking').hours,0);
  assert.deepEqual(await api('/schedule?from='+today+'&to='+today),beforeWorkload);
  const workloadPage=await admin.newPage();await workloadPage.goto('/admin.html#section=productionCapacity');
  const capacityPanel=workloadPage.locator('#productionCapacityPanel');
  await capacityPanel.getByText('Outstanding labor and projected allocation',{exact:true}).waitFor();
  await capacityPanel.getByLabel('Filter workload batch').fill(batch.batch_id);
  await capacityPanel.getByRole('button',{name:'Apply workload filters'}).click();
  await capacityPanel.getByRole('button',{name:'Inspect all batches and processes'}).click();
  await capacityPanel.locator('.production-workload-drill').getByText(/Packaging/).first().waitFor();
  for(const width of [320,390,768,1280]){await workloadPage.setViewportSize({width,height:850});assert.ok(await capacityPanel.locator('.production-workload-chart').evaluate(el=>el.getBoundingClientRect().width<=innerWidth));}
  await workloadPage.close();

  const transition='/admin/production-process-transition/'+old.batch_id;
  const preview=await api(transition+'/preview',{versionId:profile.id,mappings:{}});assert.equal(preview.conflicts.length,0);
  const request={versionId:profile.id,mappings:{},token:preview.token,confirmed:true,reviewer:'Synthetic Reviewer',reason:'Individual transition',requestId:randomUUID()};
  assert.equal((await api(transition+'/apply',request)).profileVersionId,profile.id);assert.equal((await api(transition+'/apply',request)).profileVersionId,profile.id);
  const receipts=await api(transition+'/history');assert.equal(receipts.length,1);assert.equal(receipts[0].requestId,request.requestId);
  const adminPage=await admin.newPage();await adminPage.goto('/admin.html#section=productionRequirements');await adminPage.waitForLoadState('networkidle');await adminPage.locator('#productionRequirementsPanel').getByText('Production Requirements',{exact:true}).waitFor();
  await admin.close();await worker.close();console.log(location+' '+mode+' standardized generation, N/A, employee receipt without forecast, forecast preservation and individual transition passed');
 }catch(error){console.error(fixture.getLog());throw error;}finally{const exited=once(fixture.child,'exit');fixture.child.kill();await exited;await rm(dir,{recursive:true,force:true});}
}}finally{await browser.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
