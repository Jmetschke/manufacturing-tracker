const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {DatabaseSync}=require('node:sqlite');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
const {makePlan,attach}=require('../../server/standard-processes');
const {batches}=require('../../server/production-identity');

(async()=>{
 const engine=process.env.BROWSER_ENGINE||'chromium';
 const browser=await (engine==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));
 try{for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]){
  const dir=await mkdtemp('/private/tmp/mt-calendar-groups-');let fixture=await startFixture(dir,location,mode,{permanent:true});
  try{
   let context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1280,height:900}});
   assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   const api=async(path,data,method=data?'POST':'GET')=>{const r=await context.request.fetch(path,{method,...(data?{data}:{})});assert.ok(r.ok(),await r.text());return r.json();};
   const root='/admin/production-requirements',catalog=await api(root),item=catalog.items.find(row=>row.name==='Daytime Focus Micro Pump');
   let profile=await api(root+'/items/'+item.id+'/versions',{mode:'standardized',requestId:randomUUID()});
   const route=root+'/versions/'+profile.id,basis={unit:'piece',confirmed:true},rule={method:'unit',factor:1,rounding:'exact',confirmed:true};
   profile=await api(route,{revision:profile.revision,config:{...profile.config,batchQuantity:250,batchBasis:basis,effectiveDate:'2026-01-01',processConfirmed:true,processReview:'Synthetic calendar grouping'},requirements:profile.requirements.map(row=>({...row,disposition:['cooking','packaging','counted'].includes(row.processKey)?'included':'excluded',reviewed:true,reviewNote:'Fixture',taskBasis:basis,timingBasis:basis,outputBasis:basis,scheduleConversion:rule,timingConversion:rule,outputConversion:rule,labor:{method:'fixed-batch'},rateState:'unresolved',processDependencies:[]})),requestId:randomUUID()},'PUT');
   for(const row of profile.requirements.filter(row=>row.disposition==='included'))profile=await api(route+'/approve',{revision:profile.revision,requirementId:row.id,source:'manual',seconds:7200,estimate:true,reason:'Synthetic planning estimate',requestId:randomUUID()});
   profile=await api(route+'/publish',{revision:profile.revision,reason:'Synthetic grouping fixture',requestId:randomUUID()});
   const today=new Intl.DateTimeFormat('en-CA',{timeZone:location==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
   const tomorrow=new Date(Date.parse(today)+86400000).toISOString().slice(0,10);
   const first=randomUUID(),second=randomUUID();
   await context.close();const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;
   const sourceFile=mode==='split'?fixture.shared:fixture.primary,db=new DatabaseSync(sourceFile);
   try{
     const old=db.prepare('SELECT tasks FROM schedule_days WHERE schedule_date=?').get(today);
     const payload=old?JSON.parse(old.tasks):{batchHijnx:[],batchSb:[],tasks:[],processingTasks:[],events:[],testPickups:[]};
     payload.batchHijnx??=[];payload.processingTasks??=[];payload.tasks??=[];
     for(const [id,quantity] of [[first,250],[second,251]]){
       payload.batchHijnx.push({batch_id:id,item:item.name,units:String(quantity)});
       const entry=batches(payload).find(row=>row.batch.batch_id===id);
       attach(payload,entry,makePlan(profile),[
         {processKey:'cooking',scheduleDate:today,days:1,totalHours:2,generatedTaskPlanned:true},
         {processKey:'packaging',scheduleDate:id===first?today:tomorrow,days:1,totalHours:2,generatedTaskPlanned:true},
         {processKey:'counted',scheduleDate:tomorrow,days:1,totalHours:2,generatedTaskPlanned:true}
       ]);
     }
     db.prepare('INSERT INTO schedule_days(schedule_date,tasks,updated_at) VALUES(?,?,?) ON CONFLICT(schedule_date) DO UPDATE SET tasks=excluded.tasks').run(today,JSON.stringify(payload),today);
   }finally{db.close();}
   if(fixture.shared){const source=new DatabaseSync(sourceFile,{readOnly:true}),target=new DatabaseSync(mode==='split'?fixture.primary:fixture.shared);try{target.exec('CREATE TABLE IF NOT EXISTS schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT,updated_at TEXT)');for(const row of source.prepare('SELECT * FROM schedule_days').all())target.prepare('INSERT INTO schedule_days(schedule_date,tasks,updated_at) VALUES(?,?,?) ON CONFLICT(schedule_date) DO UPDATE SET tasks=excluded.tasks').run(row.schedule_date,row.tasks,row.updated_at);}finally{source.close();target.close();}}
   fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
   context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1280,height:900}});
   assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   const snapshotPath='/admin/production-forecasts/batches/'+first,history=await api(snapshotPath);
   const forecast=await api(route+'/forecast-preview',{batchQuantity:250,apply:[],skip:[]});
   const snapshot=await api(snapshotPath,{rateResolutionRevision:forecast.rateResolutionRevision,versionId:profile.id,previousId:null,batchState:history.batch.state,basis:'piece',apply:[],skip:[],purpose:'Calendar grouping fixture',requestId:randomUUID()});
   const packaging=profile.requirements.find(row=>row.processKey==='packaging');
   await api('/admin/outstanding-production/allocations',{batchId:first,snapshotId:snapshot.id,requirementId:packaging.id,workDate:today,hours:1,requestId:randomUUID()});
   const detailPath='/admin/outstanding-production/batches/'+first,detail=await api(detailPath+'/admin-completion');
   const cooking=detail.batch.requirements.find(row=>row.processKey==='cooking');
   await api(detailPath+'/reconcile-completion',{calendarRevision:detail.calendarRevision,requestId:randomUUID(),entries:[{id:cooking.id,completed:true,mode:'total',hours:null}]});
   const before=await api('/schedule?from='+today+'&to='+today);
   const cards=(await api('/admin/outstanding-production/calendar-cards?from='+today+'&to='+tomorrow)).cards;
   const firstToday=cards.find(row=>row.batchId===first&&row.date===today);
   assert.equal(firstToday.tasks.filter(row=>row.name==='Packaging').length,1);
   assert.equal(firstToday.tasks.find(row=>row.name==='Cooking').completed,true);
   const page=await context.newPage();await page.goto('/admin.html#section=calendar');await page.waitForLoadState('networkidle');
   const grid=page.locator('#adminCalendar'),current=grid.locator('[data-schedule-date="'+today+'"]'),future=grid.locator('[data-schedule-date="'+tomorrow+'"]');
   const cardA=current.locator('[data-calendar-batch-id="'+first+'"]'),cardB=current.locator('[data-calendar-batch-id="'+second+'"]'),futureA=future.locator('[data-calendar-batch-id="'+first+'"]');
   await cardA.getByText('Packaging',{exact:true}).waitFor();await cardB.getByText('Cooking',{exact:true}).waitFor();
   assert.equal(await cardA.count(),1);assert.equal(await cardB.count(),1);
   assert.deepEqual(await cardA.locator('.calendar-production-task-list li>span:not(.calendar-task-indicator):not(.calendar-allocation-handle)').allTextContents(),['Cooking','Packaging']);
   assert.equal(await futureA.locator('.calendar-production-task-list li').count(),1);
   assert.equal(await cardA.locator('.calendar-task-indicator.complete').count(),1);
   assert.equal(await futureA.locator('.calendar-task-indicator').count(),0);
   assert.equal(await current.getByRole('button',{name:'Edit Day',exact:true}).count(),1);
   assert.equal(await grid.getByRole('button',{name:/^(Move Cook|Move Task|Open Scheduled Task|Checklist & labor)$/}).count(),0);
   for(const width of [320,390,768,1024,1280,1440]){
     await page.setViewportSize({width,height:900});
     const layout=await grid.evaluate(el=>({columns:getComputedStyle(el).gridTemplateColumns.split(' ').length,overflow:el.scrollWidth-el.clientWidth}));
     assert.ok(layout.overflow<=2,JSON.stringify({width,layout}));if(width>=1024)assert.equal(layout.columns,7);
   }
   await cardA.getByRole('button',{name:'View Batch',exact:true}).click();
   const modal=page.locator('#adminCalendarDayFocus');await modal.getByLabel('Cooking complete',{exact:true}).waitFor();
   assert.ok(await modal.getByLabel('Cooking complete',{exact:true}).isChecked());
   assert.equal(await modal.getByText('Scheduled '+(await page.evaluate(day=>formatDisplayDate(day),today)),{exact:true}).count(),3);
   assert.ok(await modal.getByLabel('Combined person-hours').count()>0);
   await modal.getByRole('button',{name:'Close',exact:true}).click();
   await futureA.getByRole('button',{name:'View Batch',exact:true}).click();
   await modal.locator('.calendar-modal-scheduled-tasks').getByText('Counted',{exact:true}).waitFor();
   assert.equal(await modal.locator('[data-admin-production-checklist],input[type=checkbox],input[type=number]').count(),0);
   await modal.getByText('Scheduling actions',{exact:true}).click();assert.ok(await modal.getByRole('button',{name:'Move Cook',exact:true}).isVisible());
   await modal.getByRole('button',{name:'Close',exact:true}).click();
   assert.deepEqual(await api('/schedule?from='+today+'&to='+today),before);
   // Dragging the allocation task still launches the independent move review.
   const transfer=await page.evaluateHandle(()=>new DataTransfer());
   await cardA.locator('.calendar-production-task-list li').filter({hasText:'Packaging'}).dispatchEvent('dragstart',{dataTransfer:transfer});
   await future.dispatchEvent('dragover',{dataTransfer:transfer});await future.dispatchEvent('drop',{dataTransfer:transfer});
   const allocationDialog=page.getByRole('dialog').filter({has:page.getByRole('heading',{name:/Packaging ·/})});
   await allocationDialog.getByLabel('Work date').waitFor();
   // Existing rescheduling form accepts the reviewed target date and maintains cook identity.
   await allocationDialog.getByLabel('Work date').fill(tomorrow);
   await allocationDialog.getByLabel('Reviewed override reason').fill('Synthetic calendar grouping move');
   await allocationDialog.getByRole('button',{name:'Preview Scheduling Impact'}).click();
   await allocationDialog.getByRole('button',{name:'Save Reviewed Allocation'}).click();
   await allocationDialog.waitFor({state:'hidden'});
   const after=await api(detailPath);
   assert.equal(after.batch.cookDate,today);
   assert.equal(after.batch.requirements.find(row=>row.id===packaging.id).allocations[0].work_date,tomorrow);
   await futureA.getByText('Packaging',{exact:true}).waitFor();
   assert.equal(await futureA.count(),1);
   // Generated calendar task dates can be changed directly from the selected work-date modal.
   await futureA.getByRole('button',{name:'View Batch',exact:true}).click();
   await modal.getByText('Scheduling actions',{exact:true}).click();
   await modal.getByRole('button',{name:'Reschedule Task · Counted',exact:true}).click();
   const later=new Date(Date.parse(tomorrow)+86400000).toISOString().slice(0,10);
   await modal.getByLabel('Task start date',{exact:true}).filter({visible:true}).fill(later);
   const generatedSave=page.waitForResponse(r=>r.url().endsWith('/admin/schedule/generated-task-date')&&r.request().method()==='PUT');
   await modal.getByRole('button',{name:'Save Task Date',exact:true}).filter({visible:true}).click();
   assert.ok((await generatedSave).ok());
   const latest=(await api('/schedule?from='+today+'&to='+today))[0];
   const previousPayload=JSON.parse(before[0].tasks),latestPayload=JSON.parse(latest.tasks);
   const oldTask=previousPayload.processingTasks.find(row=>row.batch_id===first&&row.processKey==='counted');
   const newTask=latestPayload.processingTasks.find(row=>row.batch_id===first&&row.processKey==='counted');
   assert.deepEqual(newTask,{...oldTask,scheduleDate:later,generatedTaskPlanned:true});
   assert.deepEqual(latestPayload.batchHijnx,previousPayload.batchHijnx);
   await grid.locator('[data-schedule-date="'+later+'"] [data-calendar-batch-id="'+first+'"]').getByText('Counted',{exact:true}).waitFor();
   await context.close();console.log(engine+' '+location+' '+mode+' grouped cards, date-specific checklist, responsive grid and independent drag rescheduling passed');
  }catch(error){console.error(error);console.error(fixture.getLog());throw error;}
  finally{if(fixture.child.exitCode===null&&fixture.child.signalCode===null){const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;}await rm(dir,{recursive:true,force:true});}
 }}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
