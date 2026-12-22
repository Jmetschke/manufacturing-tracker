const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
(async()=>{
 const browser=await (process.env.BROWSER_ENGINE==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));
 try{for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]){
  const dir=await mkdtemp('/private/tmp/mt-facility-');let fixture=await startFixture(dir,location,mode,{permanent:true});
  try{
   let admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850}});
   assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   const page=await admin.newPage();
   const day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
   const next=new Date(Date.parse(day)+86400000).toISOString().slice(0,10);
   const api=async(path,data,method=data?'POST':'GET',context=admin)=>{
    const r=await context.request.fetch(path,{method,...(data?{data}:{})});assert.ok(r.ok(),await r.text());return r.json();
   };
   await page.goto('/admin.html#section=calendar');await page.waitForLoadState('networkidle');
   await page.locator('.admin-calendar-day[data-schedule-date="'+day+'"]').waitFor();
   await page.evaluate(date=>editScheduleDay(date),day);
   const editor=page.locator('#scheduleEditor'),section=editor.locator('.schedule-task-section');
   assert.equal(await section.locator('.schedule-task-item,.schedule-task-units').count(),0);
   await section.getByRole('button',{name:'Manage Task List'}).click();
   await section.getByLabel('New facility task').fill('Deep cleaning');
   await section.getByRole('button',{name:'Add to List'}).click();
   await section.getByLabel('Rename Deep cleaning').waitFor();
   const [{id}]=await api('/admin/facility-tasks');
   await section.getByRole('button',{name:'Add Task',exact:true}).click();
   const first=section.locator('.facility-task-row').first();
   await first.getByLabel('Facility task',{exact:true}).selectOption(id);
   await first.getByLabel('Estimated person-hours').fill('5');
   const people=await api('/admin/employees');
   await first.getByLabel('Assigned employee (optional)').selectOption(String(people[0].id));
   await first.getByLabel('Notes (optional)').fill('Clean after production');
   await section.getByRole('button',{name:'Add Task',exact:true}).click();
   const second=section.locator('.facility-task-row').last();
   await second.getByLabel('Custom task name').fill('One-time equipment maintenance');
   await second.getByLabel('Estimated person-hours').fill('8');await second.getByLabel('Number of days').fill('2');
   assert.equal(await second.locator('details').evaluate(el=>el.open),false);
   for(const width of [320,390,768,1280]){
    await page.setViewportSize({width,height:850});
    const layout=await section.evaluate(el=>({width:el.clientWidth,scroll:el.scrollWidth,wide:[...el.querySelectorAll('*')].filter(node=>node.getBoundingClientRect().right>el.getBoundingClientRect().right+2).map(node=>[node.tagName,node.className,node.textContent.slice(0,35),node.getBoundingClientRect().width]).slice(0,12)}));assert.ok(layout.scroll<=layout.width+2,'facility editor overflows at '+width+' '+JSON.stringify(layout));
   }
   const saving=page.waitForResponse(r=>r.url().endsWith('/admin/schedule/'+day)&&r.request().method()==='PUT');
   await editor.getByRole('button',{name:'Save Day',exact:true}).click();assert.ok((await saving).ok());
   const [saved]=await api('/schedule?from='+day+'&to='+day);
   const payload=JSON.parse(saved.tasks);assert.equal(payload.tasks.length,2);assert.ok(payload.tasks.every(row=>!row.item&&!row.units&&!row.batch_id));
   const [cleaning,maintenance]=payload.tasks;
   assert.equal(cleaning.facilityCatalogId,id);assert.equal(cleaning.facilityNotes,'Clean after production');
   // A rename and archive affect the dropdown, never the original scheduled name.
   const catalog=await api('/admin/facility-tasks');
   const renamed=await api('/admin/facility-tasks/'+id,{name:'Kitchen cleaning',revision:catalog[0].revision},'PUT');
   await api('/admin/facility-tasks/'+id,{revision:renamed[0].revision},'DELETE');
   assert.equal(JSON.parse((await api('/schedule?from='+day+'&to='+day))[0].tasks).tasks[0].text,'Deep cleaning');
   const capacity=await api('/admin/production-capacity/dashboard?from='+day+'&to='+next);
   assert.deepEqual(capacity.days.map(row=>row.scheduledFacility),[9,4]);
   // Restart split-file fixtures to avoid unrelated libSQL file mirror lock contention.
   if(mode==='split'){
    await admin.close();const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;
    fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
    admin=await browser.newContext({baseURL:fixture.baseURL});
    assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   }
   const worker=await browser.newContext({baseURL:fixture.baseURL});
   assert.ok((await worker.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
   assert.equal((await worker.request.get('/admin/facility-tasks')).status(),403);
   const employee=await worker.newPage();await employee.goto('/');await employee.waitForLoadState('networkidle');
   await employee.evaluate(()=>{showTab("schedule");return loadSchedule();});
   const cell=employee.locator('#scheduleCalendar .schedule-cell').filter({hasText:'Deep cleaning'});
   await cell.first().click();
   const activity=employee.locator('#scheduleDayFocus .calendar-focus-item').filter({hasText:'Deep cleaning'});
   await activity.getByLabel('Actual person-hours').fill('4.25');
   const actual=employee.waitForResponse(r=>r.url().endsWith('/schedule/facility-task-activity'));
   await activity.getByRole('button',{name:'Save Actual Hours'}).click();assert.ok((await actual).ok());
   const completion=employee.waitForResponse(r=>r.url().endsWith('/schedule/facility-task-activity'));
   await activity.getByLabel('Completed',{exact:true}).check();assert.ok((await completion).ok());
   const [updated]=await api('/schedule?from='+day+'&to='+day);
   let task=JSON.parse(updated.tasks).tasks.find(row=>row.facilityTaskId===cleaning.facilityTaskId);
   assert.equal(task.facilityActuals[day].hours,4.25);assert.deepEqual(task.completedDates,[day]);
   assert.equal(task.facilityHistory.length,2);
   // An administrator can independently correct labor and reopen.
   const {randomUUID}=require('node:crypto');
   await api('/schedule/facility-task-activity',{sourceDate:day,activeDate:day,taskIndex:0,taskId:cleaning.facilityTaskId,taskName:cleaning.text,actualHours:4.5,completed:false,requestId:randomUUID()},'PUT');
   task=JSON.parse((await api('/schedule?from='+day+'&to='+day))[0].tasks).tasks.find(row=>row.facilityTaskId===cleaning.facilityTaskId);
   assert.equal(task.facilityActuals[day].hours,4.5);assert.deepEqual(task.completedDates,[]);
   assert.equal(task.facilityHistory.length,3);
   await admin.close();await worker.close();console.log(location+' '+mode+' facility catalog, schedule editor, capacity, employee actual hours and admin reopening passed');
  }catch(error){console.error(fixture.getLog());throw error;}
  finally{const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;await rm(dir,{recursive:true,force:true});}
 }}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
