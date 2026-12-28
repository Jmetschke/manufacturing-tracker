// The owner-approved private fixture is supplied locally and never committed.
const assert=require('node:assert/strict');
const fs=require('node:fs');
const {mkdtemp,rm}=require('node:fs/promises');
const {once}=require('node:events');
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
          assert.equal(resolved.length,1);
          const [card]=resolved;
          assert.equal(card.cookDate,original.cookDate);
          assert.deepEqual(card.tasks.map(row=>row.name),original.tasks.map(row=>row.name));
          const cell=page.locator('[data-schedule-date="'+card.date+'"]');
          const rendered=cell.locator('[data-calendar-batch-id="'+card.batchId+'"]');
          await rendered.getByRole('button',{name:'View Batch'}).waitFor();
          assert.equal(await rendered.count(),1);
          assert.equal(await rendered.locator('.calendar-production-task-list li').count(),original.tasks.length);
          if(!original.tasks.length){
            await rendered.getByText('Batch scheduled · no tasks assigned this date').waitFor();
            assert.ok(card.otherWorkDates.length);
            assert.ok(await rendered.getByText('Work scheduled:',{exact:false}).isVisible());
          }else assert.ok(await rendered.getByText('Assigned work · Batch date',{exact:false}).isVisible());
          await rendered.getByRole('button',{name:'View Batch'}).click();
          const modal=page.locator('#adminCalendarDayFocus');
          await modal.getByRole('button',{name:'Edit Batch'}).waitFor();
          assert.equal(await page.locator('#adminCalendarDayFocusTitle').textContent(),card.product);
          assert.equal(await modal.locator('.calendar-modal-scheduled-tasks li').count(),original.tasks.length);
          if(!original.tasks.length)assert.ok(await modal.getByText('Batch scheduled · no tasks assigned this date').isVisible());
          await modal.getByRole('button',{name:'Close',exact:true}).click();
        }
        await context.close();console.log(engine+' '+location+' '+mode+': '+copy.cards.length+' actual-copy calendar cards and authoritative modal openings passed');
      }finally{
        if(fixture?.child.exitCode===null&&fixture.child.signalCode===null){const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;}
        await rm(dir,{recursive:true,force:true});
      }
    }
  }finally{await browser.close();}
})().catch(error=>{console.error(error.message);process.exitCode=1});
