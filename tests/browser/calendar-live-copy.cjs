// The owner-approved private fixture is supplied locally and never committed.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {mkdtemp,rm}=require('node:fs/promises');
const {once}=require('node:events');
const {randomUUID}=require('node:crypto');
const {DatabaseSync}=require('node:sqlite');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');

(async()=>{
  const copy=JSON.parse(fs.readFileSync(process.env.MT_AFFECTED_CALENDAR_FIXTURE,'utf8'));
  const engine=process.env.BROWSER_ENGINE||'chromium';
  const browser=await (engine==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));
  try{
    for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]){
      const dir=await mkdtemp('/private/tmp/mt-live-calendar-copy-');
      let fixture;
      try{
        fixture=await startFixture(dir,location,mode,{permanent:true});
        const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;
        for(const file of [fixture.primary,fixture.shared].filter(Boolean)){
          const db=new DatabaseSync(file);
          try{
            db.exec('CREATE TABLE IF NOT EXISTS schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT,updated_at TEXT)');
            const insert=db.prepare('INSERT INTO schedule_days(schedule_date,tasks,updated_at) VALUES(?,?,?) ON CONFLICT(schedule_date) DO UPDATE SET tasks=excluded.tasks,updated_at=excluded.updated_at');
            for(const row of copy.rows)insert.run(row.schedule_date,row.tasks,row.schedule_date);
          }finally{db.close();}
        }
        fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
        const context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1440,height:900}});
        assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
        const begin=copy.cards.map(row=>row.date).sort()[0],end=copy.cards.map(row=>row.date).sort().at(-1);
        const api=await context.request.get('/admin/outstanding-production/calendar-cards?from='+begin+'&to='+end);
        assert.ok(api.ok());const {cards}=await api.json();
        const page=await context.newPage();await page.goto('/admin.html#section=calendar');await page.waitForLoadState('networkidle');await page.locator('#adminCalendar [data-schedule-date]').first().waitFor();
        await page.evaluate(day=>{adminCalendarStartDate=startOfWeek(new Date(day+'T12:00:00'));return loadAdminCalendar()},begin);
        for(const original of copy.cards){
          const resolved=cards.filter(row=>row.batchId===original.batchId&&row.date===original.date);
          if(!original.tasks.length){
            assert.equal(resolved.length,0);
            continue;
          }
          assert.equal(resolved.length,1);
          const [card]=resolved;
          assert.equal(card.cookDate,original.cookDate);
          assert.deepEqual(card.tasks.map(row=>row.name),original.tasks.map(row=>row.name));
          const cell=page.locator('[data-schedule-date="'+card.date+'"]');
          const rendered=cell.locator('[data-calendar-batch-id="'+card.batchId+'"]');
          await rendered.getByRole('button',{name:'View Batch'}).waitFor();
          assert.equal(await rendered.count(),1);
          assert.equal(await rendered.locator('.calendar-production-task-list li').count(),original.tasks.length);
          assert.ok(await rendered.getByText('Assigned work · Batch date',{exact:false}).isVisible());
          assert.ok(await rendered.getByText('Legacy batch · transition review required').isVisible());
          await rendered.getByRole('button',{name:'View Batch'}).click();
          const modal=page.locator('#adminCalendarDayFocus');
          await modal.getByRole('button',{name:'Edit Batch'}).waitFor();
          assert.equal(await page.locator('#adminCalendarDayFocusTitle').textContent(),card.product);
          assert.equal(await modal.locator('.calendar-modal-scheduled-tasks li').count(),original.tasks.length);
          await modal.getByRole('button',{name:'Close',exact:true}).click();
        }
        const chosen=copy.cards.find(row=>row.tasks.length);
        const card=page.locator('[data-schedule-date="'+chosen.date+'"] [data-calendar-batch-id="'+chosen.batchId+'"]');
        await card.getByRole('button',{name:'View Batch'}).click();
        const modal=page.locator('#adminCalendarDayFocus');
        await modal.getByText('Review Standardized Transition',{exact:true}).click();
        await modal.getByText('Original task history',{exact:false}).waitFor();
        await modal.getByLabel('Schedule date (optional)').first().fill(chosen.date);
        await modal.getByLabel('Transition reason').fill('Synthetic administrative review of copied record');
        await modal.getByRole('button',{name:'Review transition',exact:true}).click();
        const approve=modal.getByRole('button',{name:'Approve reviewed transition'});
        await approve.waitFor();await page.waitForFunction(()=>Array.from(document.querySelectorAll('#adminCalendarDayFocus button')).some(b=>b.textContent==='Approve reviewed transition'&&!b.disabled));
        page.once('dialog',dialog=>dialog.accept());
        const response=page.waitForResponse(r=>r.url().endsWith('/production-process-transition/'+chosen.batchId+'/apply'));
        await approve.click();const applied=await response;assert.ok(applied.ok(),await applied.text());
        const plan=await applied.json();assert.equal(plan.provisional,true);assert.equal(plan.processes.length,6);
        assert.equal(plan.transition.originalTasks.length,chosen.tasks.length);
        assert.ok(plan.transition.originalTasks.every(task=>task.scheduleDate===chosen.date));
        assert.deepEqual(plan.transition.reviewedCompleted,[]);
        const detail=await context.request.get('/admin/outstanding-production/batches/'+chosen.batchId+'/admin-completion');
        assert.ok(detail.ok(),await detail.text());const model=await detail.json();
        assert.equal(model.batch.requirements.length,6);assert.ok(model.batch.requirements.every(row=>row.status!=='completed'));
        // Create a second batch of the same product through the normal day-save route.
        const source=await context.request.get('/schedule?from='+chosen.cookDate+'&to='+chosen.cookDate);
        const [row]=await source.json();const payload=JSON.parse(row.tasks);
        const field=chosen.brand==='sb'?'batchSb':'batchHijnx';
        payload[field].push({item:chosen.product,units:'123',_newBatch:true,checklist:{cooking:true}});
        const saved=await context.request.put('/admin/schedule/'+chosen.cookDate,{data:{tasks:JSON.stringify(payload),base_revision:row.revision}});
        assert.ok(saved.ok(),await saved.text());const next=JSON.parse((await saved.json()).tasks),created=next[field].at(-1);
        assert.equal(created.processPlan.provisional,true);assert.notEqual(created.batch_id,chosen.batchId);
        assert.equal(next.processingTasks.filter(task=>task.batch_id===created.batch_id).length,6);
        assert.ok(next.processingTasks.filter(task=>task.batch_id===created.batch_id).every(task=>task.processKey&&task.scheduleDate===chosen.cookDate&&task.totalHours===0));
        assert.ok(Object.values(created.checklist).every(value=>value===false));
        const worker=await browser.newContext({baseURL:fixture.baseURL});
        assert.ok((await worker.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
        const progressPath='/production-progress/'+created.batch_id;
        const checklist=await (await worker.request.get(progressPath)).json();
        assert.equal(checklist.rows.length,6);assert.ok(checklist.rows.every(row=>row.editable));
        const people=await (await worker.request.get('/production-labor/roster')).json();
        const first=checklist.rows.find(row=>row.checklistKey==='cooking');
        const completed=await worker.request.post(progressPath,{data:{requestId:randomUUID(),employeeId:people[0].id,progress:100,requirementId:first.id,
          revision:first.revision,calendarRevision:checklist.calendarRevision,sequenceRevision:checklist.sequenceRevision,confirmedPreceding:[]}});
        assert.ok(completed.ok(),await completed.text());
        assert.equal((await completed.json()).rows.find(row=>row.id===first.id).status,'completed');
        await worker.close();

        await context.close();console.log(engine+' '+location+' '+mode+': '+copy.cards.filter(row=>row.tasks.length).length+' actual-copy work cards, redundant anchors removed, administrative transition and new standardized creation passed');
      }finally{
        if(fixture?.child.exitCode===null&&fixture.child.signalCode===null){const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;}
        await rm(dir,{recursive:true,force:true});
      }
    }
  }finally{await browser.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1});
