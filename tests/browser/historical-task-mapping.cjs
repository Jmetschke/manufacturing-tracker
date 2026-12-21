const assert=require('node:assert/strict');const {randomUUID}=require('node:crypto');const {once}=require('node:events');const {mkdtemp,rm}=require('node:fs/promises');const {DatabaseSync}=require('node:sqlite');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');const {startFixture}=require('./application-shell.cjs');
(async()=>{const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});try{for(const [location,mode] of [['IL','primary'],['NY','split']]){
 const dir=await mkdtemp('/private/tmp/mt-historical-map-');let fixture=await startFixture(dir,location,mode,{permanent:true});
 try{
  // Seed only synthetic local measurement evidence with the server stopped.
  let exited=once(fixture.child,'exit');fixture.child.kill();await exited;
  const db=new DatabaseSync(fixture.primary);let item,taskA,taskB;
  try{item=db.prepare("SELECT id,name FROM items WHERE name='Daytime Focus Micro Pump'").get();
    taskA=db.prepare("SELECT id,name FROM tasks WHERE name='Counting (5\'\'s)'").get();
    if(!taskA)taskA=db.prepare('SELECT id,name FROM tasks ORDER BY id LIMIT 1').get();
    taskB=db.prepare('SELECT id,name FROM tasks WHERE id<>? ORDER BY id LIMIT 1').get(taskA.id);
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
  const workspace=page.locator('#productionRequirementsPanel');const advanced=workspace.getByText('Advanced Settings',{exact:true});if(!await advanced.evaluate(el=>el.parentElement.open))await advanced.click();const section=workspace.locator('details').filter({has:page.locator('summary').getByText('Historical Task Mapping',{exact:true})}).last();
  await section.locator(':scope > summary').click();await section.getByLabel('Historical task',{exact:true}).selectOption(String(taskA.id));
  await section.getByLabel('Standardized process',{exact:true}).selectOption('packaging');await section.getByLabel('Recorded historical measurement unit').fill('piece');
  await section.getByLabel('Confirm historical unit and conversion').check();await section.getByLabel('Confirm this is distinct labor and not another recording of the same work').check();
  await section.getByLabel('Reviewing administrator',{exact:true}).fill('Synthetic Reviewer');await section.getByLabel('Mapping review reason').fill('Reviewed first activity');
  await section.getByRole('button',{name:'Preview Historical Mapping'}).click();await section.getByLabel('Confirm individual historical mapping').check();await section.getByRole('button',{name:'Save Historical Mapping'}).click();
  await section.getByText(/Historical Mapping History/).waitFor();
  const req=draft.requirements.find(row=>row.processKey==='packaging');const combined=await api(mapping+'/process-preview',{versionId:draft.id,requirementId:req.id,quantity:250});
  assert.equal(combined.totalSeconds,700);assert.equal(combined.components.length,2);
  await section.getByText('Preview Combined Process Labor',{exact:true}).click();await section.getByRole('button',{name:'Calculate Combined Process Estimate'}).click();await section.getByText('Total 700 person-seconds').waitFor();
  await section.getByLabel('Estimate reviewer').fill('Synthetic Reviewer');await section.getByLabel('Mapped estimate approval reason').fill('Reviewed combined activities');await section.getByLabel('Confirm mapped historical process estimate').check();const approved=page.waitForResponse(response=>response.url().endsWith(route+'/approve')&&response.request().method()==='POST');await section.getByRole('button',{name:'Approve Mapped Historical Estimate'}).click();assert.ok((await approved).ok());
  draft=await api(route);const profile=await api(route+'/publish',{revision:draft.revision,reason:'Published reviewed mapped process',requestId:randomUUID()});
  const forecast=await api(route+'/forecast-preview',{batchQuantity:250,apply:[],skip:[]});assert.equal(forecast.totalLaborSeconds,700);assert.equal(forecast.rows[0].rateProvenance.source,'mapped_historical_estimate');assert.equal(forecast.rows[0].mappedContributions.length,2);
  const source=await api('/admin/entries');assert.equal(source.length,2);assert.equal(profile.requirements.find(row=>row.id===req.id).approval.source,'mapped');
  await admin.close();await employee.close();console.log(location+' '+mode+' individual mapping, conversions, mapped approval, immutable historical records and planning provenance passed');
 }catch(error){console.error(fixture.getLog());throw error;}finally{if(fixture.child.exitCode===null){const exited=once(fixture.child,'exit');fixture.child.kill();await exited;}await rm(dir,{recursive:true,force:true});}
}}finally{await browser.close();}})().catch(error=>{console.error(error);process.exitCode=1;});
