const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');const {once}=require('node:events');const {mkdtemp,rm}=require('node:fs/promises');const {DatabaseSync}=require('node:sqlite');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');const {startFixture}=require('./application-shell.cjs');
(async()=>{const browser=await (process.env.BROWSER_ENGINE==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));try{for(const [location,mode] of [['IL','primary'],['NY','split']]){
 const dir=await mkdtemp('/private/tmp/mt-historical-map-');let fixture=await startFixture(dir,location,mode,{permanent:true});
 try{
  // Seed only synthetic local measurement evidence with the server stopped.
  let exited=once(fixture.child,'exit');fixture.child.kill();await exited;
  const db=new DatabaseSync(fixture.primary);let item,taskA,taskB;
  try{item=db.prepare("SELECT id,name FROM items WHERE name='Daytime Focus Micro Pump'").get();
    taskA=db.prepare("SELECT id,name FROM tasks WHERE name='Counting (5\'\'s)'").get();
    if(!taskA)taskA=db.prepare('SELECT id,name FROM tasks ORDER BY id LIMIT 1').get();
    taskB=db.prepare('SELECT id,name FROM tasks WHERE id<>? ORDER BY id LIMIT 1').get(taskA.id);
    const taskC=db.prepare('SELECT id FROM tasks WHERE id NOT IN (?,?) ORDER BY id LIMIT 1').get(taskA.id,taskB.id);
    db.prepare('INSERT OR IGNORE INTO item_task_assignments(item_id,task_id) VALUES (?,?)').run(item.id,taskC.id);
    const insert=db.prepare('INSERT INTO time_logs(item_id,task_id,employee,work_date,start_time,end_time,duration_seconds,quantity) VALUES(?,?,?,?,?,?,?,?)');
    insert.run(item.id,taskA.id,'Synthetic Employee','2026-12-17','2026-12-17T08:00:00Z','2026-12-17T09:00:00Z',200,100);
    insert.run(item.id,taskB.id,'Synthetic Employee','2026-12-17','2026-12-17T09:00:00Z','2026-12-17T10:00:00Z',80,10);
  }finally{db.close();}
  fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
  const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850}}),employee=await browser.newContext({baseURL:fixture.baseURL});
  assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());assert.ok((await employee.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
  const api=async(path,data,method=data?'POST':'GET')=>{const r=await admin.request.fetch(path,{method,...(data?{data}:{})});assert.ok(r.ok(),await r.text());return r.json();};
  const root='/admin/production-requirements';let draft=await api(root+'/items/'+item.id+'/versions',{mode:'standardized',requestId:randomUUID()});const route=root+'/versions/'+draft.id;
  const basis={unit:'piece',confirmed:true},rule={method:'unit',factor:1,rounding:'exact',confirmed:true};
  draft=await api(route,{revision:draft.revision,config:{...draft.config,batchQuantity:250,batchBasis:basis,effectiveDate:'2026-01-01',processConfirmed:true,processReview:'Fixture standardized'},requirements:draft.requirements.map(row=>({...row,disposition:row.processKey==='packaging'?'included':'excluded',reviewed:true,reviewNote:'Fixture',taskBasis:basis,timingBasis:basis,outputBasis:basis,scheduleConversion:rule,outputConversion:rule,labor:{method:'fixed-batch'},rateState:'unresolved',unresolvedReason:'Mapped historical labor pending'})),requestId:randomUUID()},'PUT');
  const mapping='/admin/historical-task-mapping/'+item.id;
  assert.equal((await employee.request.get(mapping+'?versionId='+draft.id)).status(),403);
  const view=await api(mapping+'?versionId='+draft.id);assert.ok(view.tasks.some(row=>row.id===taskA.id&&row.sample.secondsPerUnit===2));
  async function decide(body){const preview=await api(mapping+'/preview',body);await api(mapping+'/decision',{...body,token:preview.token,confirmed:true,requestId:randomUUID()});}
  for(const task of view.tasks.filter(row=>row.id!==taskA.id))await decide({versionId:draft.id,taskId:task.id,revision:0,status:task.id===taskB.id?'mapped':'excluded',processKey:'packaging',timingBasis:{unit:'bag',confirmed:true},conversion:{method:'group',factor:10,rounding:'exact',confirmed:true},distinctLabor:true,reviewer:'Synthetic Reviewer',reason:'Reviewed fixture'});
  const page=await admin.newPage();await page.goto('/admin.html#section=productionRequirements');await page.waitForLoadState('networkidle');
  await page.evaluate(id=>showAdminTab('productionRequirements',{itemId:id}),item.id);
  const workspace=page.locator('#productionRequirementsPanel');
  await workspace.locator('.standard-process-row').first().waitFor();assert.equal(await workspace.locator('.standard-process-row').count(),6);
  const section=workspace.locator('details').filter({has:page.locator('summary').getByText('Historical Task Mapping',{exact:true})}).last();
  await section.locator(':scope > summary').click();
  const row=section.locator('.historical-mapping-group').filter({has:page.getByLabel('Map '+taskA.name,{exact:true})});
  await row.getByLabel('Map '+taskA.name,{exact:true}).selectOption('packaging');
  assert.equal(await row.getByLabel('Recorded historical measurement unit').inputValue(),'piece');
  assert.equal(await row.getByLabel('Confirm recorded unit and conversion').isChecked(),false);
  assert.equal(await section.getByLabel('Reviewing administrator',{exact:true}).count(),0);
  await section.getByText('Unsaved mapping preview').waitFor();
  const saved=page.waitForResponse(response=>response.url().endsWith(mapping+'/decision')&&response.request().method()==='POST');
  await section.getByRole('button',{name:'Save Historical Mappings',exact:true}).click();assert.ok((await saved).ok());
  const req=draft.requirements.find(row=>row.processKey==='packaging');
  const pendingUnit=await api(mapping+'/process-preview',{versionId:draft.id,requirementId:req.id,quantity:250});
  assert.equal(pendingUnit.totalSeconds,null);assert.equal(pendingUnit.knownSeconds,200);
  assert.equal(pendingUnit.counts.needsMeasurement,1);
  const processRow=workspace.locator('.standard-process-row').filter({has:page.getByLabel('Packaging applicability',{exact:true})});
  await processRow.getByText('Resolve 1 measurement confirmation',{exact:true}).click();
  const confirmed=page.waitForResponse(response=>response.url().endsWith(mapping+'/decision')&&response.request().method()==='POST');
  await processRow.getByRole('button',{name:'Confirm '+taskA.name+': 1 recorded unit = 1 piece',exact:true}).click();
  assert.ok((await confirmed).ok());
  const combined=await api(mapping+'/process-preview',{versionId:draft.id,requirementId:req.id,quantity:250});
  assert.equal(combined.totalSeconds,700);assert.equal(combined.components.length,2);
  assert.deepEqual(combined.counts,{mapped:2,contributing:2,withoutTiming:0,needsMeasurement:0,otherUnresolved:0});
  await processRow.locator('.standard-history-stats').getByText(/Historical average · 2.8 sec\/piece/).waitFor();
  assert.equal(await processRow.locator('.standard-history-tasks').textContent(),'2 mapped · 2 contributing · 0 without timing · 0 requiring unit confirmation');
  assert.equal(await processRow.getByLabel('Packaging estimated person-hours').getAttribute('placeholder'),'0.1944');
  assert.equal(await processRow.locator('.standard-estimate-status').textContent(),'Complete');
  assert.equal(await processRow.locator('.standard-estimate-value').textContent(),'11 min 40 sec');
  assert.match(await processRow.locator('.standard-estimate-batch').textContent(),/250 piece/);
  assert.equal(await processRow.getByLabel('Packaging estimated person-hours').isVisible(),false);
  await processRow.getByText('Historical calculation details',{exact:true}).click();
  await processRow.getByText(new RegExp(taskA.name.replace(/[.*+?^{}$()|[\]\\]/g,'\\$&')+' ·')).first().waitFor();
  await workspace.locator('.standard-batch-estimate-metric').filter({hasText:'Complete batch estimate'}).getByText('0.1944 person-hours',{exact:true}).waitFor();
  assert.equal((await api(route)).requirements.find(row=>row.id===req.id).approval,null);

  const missingTask=view.tasks.find(task=>task.sample.valid===0);
  assert.ok(missingTask);
  if(missingTask){
    const missingRow=section.locator('.historical-mapping-group').filter({has:page.getByLabel('Map '+missingTask.name,{exact:true})});
    await missingRow.getByLabel('Map '+missingTask.name,{exact:true}).selectOption('packaging');
    assert.equal(await missingRow.getByLabel('Recorded historical measurement unit').isVisible(),false);
    const savedMissing=page.waitForResponse(response=>response.url().endsWith(mapping+'/decision')&&response.request().method()==='POST');
    await section.getByRole('button',{name:'Save Historical Mappings',exact:true}).click();assert.ok((await savedMissing).ok());
    await processRow.locator('.standard-estimate-status').getByText('Partial',{exact:true}).waitFor();
    assert.match(await processRow.locator('.standard-history-tasks').textContent(),/1 without timing/);
    assert.equal(await processRow.locator('.standard-estimate-value').textContent(),'11 min 40 sec');
    await workspace.locator('.standard-batch-estimate-metric').filter({hasText:'Known labor subtotal'}).getByText('0.1944 person-hours',{exact:true}).waitFor();
    assert.equal(await workspace.locator('.standard-batch-estimate-metric').filter({hasText:'Complete batch estimate'}).locator('strong').textContent(),'Unavailable');
    await missingRow.getByLabel('Map '+missingTask.name,{exact:true}).selectOption('excluded');
    const savedExcluded=page.waitForResponse(response=>response.url().endsWith(mapping+'/decision')&&response.request().method()==='POST');
    await section.getByRole('button',{name:'Save Historical Mappings',exact:true}).click();assert.ok((await savedExcluded).ok());
    await processRow.locator('.standard-estimate-status').getByText('Complete',{exact:true}).waitFor();
  }
  for(const width of [320,390,768,1024,1440]){await page.setViewportSize({width,height:850});assert.ok(await processRow.evaluate(el=>el.getBoundingClientRect().width<=innerWidth&&el.scrollWidth<=el.clientWidth+2));assert.ok(await processRow.locator('.standard-estimate-value').isVisible());}
  // Quantity changes are previewed immediately through the existing calculator.
  const quantity=workspace.getByLabel('Standard batch quantity',{exact:true});
  await quantity.fill('500');
  await processRow.locator('.standard-estimate-value').getByText('23 min 20 sec',{exact:true}).waitFor();
  assert.match(await processRow.locator('.standard-estimate-batch').textContent(),/500 piece/);
  assert.equal((await api(route)).config.batchQuantity,250);
  await quantity.fill('250');
  await processRow.locator('.standard-estimate-value').getByText('11 min 40 sec',{exact:true}).waitFor();
  // A saved manual estimate has precedence while the historical breakdown remains visible.
  await processRow.getByText('Edit process estimate',{exact:true}).click();
  await processRow.getByLabel('Packaging estimated person-hours').fill('1');
  const manualSaved=page.waitForResponse(response=>response.url().endsWith(route+'/approve')&&response.request().method()==='POST');
  await workspace.getByRole('button',{name:'Save Draft',exact:true}).click();assert.ok((await manualSaved).ok());
  await workspace.locator('.standard-batch-estimate-metric').filter({hasText:'Complete batch estimate'}).getByText('1 person-hours',{exact:true}).waitFor();
  assert.equal(await processRow.locator('.standard-estimate-value').textContent(),'1 hr');
  assert.equal(await processRow.locator('.standard-estimate-status').textContent(),'Complete');
  assert.match(await processRow.locator('.standard-rate-source').textContent(),/manual/i);
  await processRow.locator('.standard-history-stats').getByText(/Historical average · 2.8 sec\/piece/).waitFor();
  assert.equal(await processRow.locator('.standard-history-tasks').textContent(),'2 mapped · 2 contributing · 0 without timing · 0 requiring unit confirmation');
  assert.equal((await api(route)).requirements.find(row=>row.id===req.id).approval.source,'manual');
  await processRow.getByText('Edit process estimate',{exact:true}).click();
  await processRow.getByLabel('Packaging estimated person-hours').fill('');
  const cleared=page.waitForResponse(response=>response.url().endsWith(route)&&response.request().method()==='PUT');
  await workspace.getByRole('button',{name:'Save Draft',exact:true}).click();assert.ok((await cleared).ok());
  await workspace.locator('.standard-batch-estimate-metric').filter({hasText:'Complete batch estimate'}).getByText('0.1944 person-hours',{exact:true}).waitFor();
  await section.locator(':scope > summary').click();
  page.once('dialog',dialog=>dialog.accept());
  const approved=page.waitForResponse(response=>response.url().endsWith(route+'/approve')&&response.request().method()==='POST');await section.getByRole('button',{name:'Approve Mapped Historical Estimate'}).click();assert.ok((await approved).ok());
  draft=await api(route);const profile=await api(route+'/publish',{revision:draft.revision,reason:'Published reviewed mapped process',requestId:randomUUID()});
  const forecast=await api(route+'/forecast-preview',{batchQuantity:250,apply:[],skip:[]});assert.equal(forecast.totalLaborSeconds,700);assert.equal(forecast.rows[0].rateProvenance.source,'mapped_historical_estimate');assert.equal(forecast.rows[0].mappedContributions.length,2);
  const source=await api('/admin/entries');assert.equal(source.length,2);assert.equal(profile.requirements.find(row=>row.id===req.id).approval.source,'mapped');
  await admin.close();await employee.close();console.log(location+' '+mode+' individual mapping, conversions, mapped approval, immutable historical records and planning provenance passed');
 }catch(error){console.error(fixture.getLog());throw error;}finally{if(fixture.child.exitCode===null){const exited=once(fixture.child,'exit');fixture.child.kill();await exited;}await rm(dir,{recursive:true,force:true});}
}}finally{await browser.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
