const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture,configureChecklist}=require('./application-shell.cjs');
const batchId='64e690e0-64fc-4d51-9545-cda522edd7f8';
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]) {
      const directory=await mkdtemp('/private/tmp/mt-stage7h-daily-');
      const fixture=await startFixture(directory,location,mode,{permanent:true});
      try {
        const admin=await browser.newContext({baseURL:fixture.baseURL});
        const employee=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:375,height:820}});
        assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
        assert.ok((await employee.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
        await configureChecklist(admin.request,{sequence:true});
        await employee.addInitScript(()=>Object.defineProperty(crypto,'randomUUID',{value:undefined}));
        const page=await employee.newPage();
        await page.goto('/#section=daily');
        const daily=page.locator('#dailyWorkingBatches');
        const card=daily.locator('article').filter({hasText:'Daytime Focus Micro Pump'});
        const before=await (await admin.request.get('/admin/production-labor')).json();
        await card.getByText(/0 of 3 required tasks.*Next: Prepare first/).waitFor();
        const roster=await (await employee.request.get('/production-labor/roster')).json();
        await page.getByLabel('Checklist employee').selectOption(String(roster[0].id));
        await card.getByText('View Checklist',{exact:true}).click();
        const later=card.locator('details').filter({has:page.getByText(/Counting.*Pending/)}).last();
        await later.locator('summary').click();
        await later.getByRole('button',{name:'Confirm Requirement Complete'}).click();
        const dialog=page.getByRole('dialog',{name:'Confirm production tasks'});
        await dialog.getByText('Prepare first',{exact:true}).waitFor();
        await dialog.getByRole('button',{name:'Cancel'}).click();
        await card.getByText(/0 of 3 required tasks/).waitFor();
        await later.getByRole('button',{name:'Confirm Requirement Complete'}).click();
        await dialog.getByRole('button',{name:'Confirm All as Complete'}).click();
        await card.getByText(/2 of 3 required tasks.*Next: Later work/).waitFor();
        const shared=await (await admin.request.get('/admin/production-progress/'+batchId)).json();
        assert.equal(shared.audit.length,1);
        assert.equal(shared.audit[0].tasks.length,2);
        const after=await (await admin.request.get('/admin/production-labor')).json();
        assert.equal(before.sessions.length,after.sessions.length);
        await card.getByText('Batch Details',{exact:true}).click();
        await card.getByText(/final count entered in Metrc/i).waitFor();
        await card.getByLabel('Metrc #',{exact:true}).fill('SYNTHETIC-7H-METRC');
        await card.getByRole('button',{name:'Save Metrc #',exact:true}).click();
        await card.getByText('Metrc # saved.',{exact:true}).waitFor();
        await card.getByLabel(/Priority for/).selectOption('1');
        await card.getByText(/High priority/).waitFor();
        assert.ok(await daily.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await admin.close();await employee.close();
        console.log(location,mode,'daily worklist and checklist passed');
      } finally {
        const exited=once(fixture.child,'exit');fixture.child.kill();await exited;
        await rm(directory,{recursive:true,force:true});
      }
    }
  } finally {await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
