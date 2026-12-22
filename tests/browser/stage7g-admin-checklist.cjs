const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {startFixture,configureChecklist}=require('./application-shell.cjs');

const batch='64e690e0-64fc-4d51-9545-cda522edd7f8';
const modes=[['IL','primary'],['NY','split'],['NY','single']];
(async()=>{
  const browser=await (process.env.BROWSER_ENGINE==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));
  try {
    for(const [location,authority] of modes) {
      const dir=await mkdtemp('/private/tmp/mt-7g-admin-checklist-');
      const fixture=await startFixture(dir,location,authority,{permanent:true});
      try {
        const context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:375,height:810}});
        const employee=await browser.newContext({baseURL:fixture.baseURL});
        assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
        assert.ok((await employee.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
        await configureChecklist(context.request,{sequence:true});
        const route='/admin/production-progress/'+batch;
        assert.equal((await employee.request.get(route)).ok(),false);
        const initial=await (await context.request.get(route)).json();
        assert.equal(initial.rows.find(row=>row.name==='Later work').sequenceStatus,'pending');
        const page=await context.newPage();
        await page.goto('/admin.html#section=outstandingProduction&batchId='+batch);
        await page.getByText('Advanced Filters',{exact:true}).click();
        await page.getByLabel('Work scope').selectOption('all');
        await page.getByLabel('Product or permanent batch ID').fill(batch);
        await page.getByRole('button',{name:'Apply Work Filters'}).click();
        const panel=page.locator('#outstandingProductionPanel');
        await panel.locator('.production-work-card > summary').click();
        await panel.getByText('Scheduling, forecasting and diagnostics',{exact:true}).click();
        const checklist=panel.locator('[data-admin-production-checklist]:not(.admin-completion)');
        if(!await checklist.evaluate(el=>el.open))await checklist.locator(':scope > summary').click();
        await checklist.getByLabel('Confirmation employee').selectOption(String(initial.people[0].id));
        await checklist.getByText(/Later work.*Pending/).click();
        await checklist.getByText('Confirm Requirement Complete',{exact:true}).last().click();
        await page.getByRole('dialog').getByText('Prepare first',{exact:true}).waitFor();
        await page.getByRole('dialog').getByText('Cancel',{exact:true}).click();
        assert.equal((await (await context.request.get(route)).json()).audit.length,0);
        await checklist.getByText('Mark All Complete',{exact:true}).click();
        const dialog=page.getByRole('dialog');
        assert.equal(await dialog.getByText('Optional work',{exact:true}).count(),0);
        const saved=page.waitForResponse(response=>response.url().endsWith(route)&&response.request().method()==='POST');
        await dialog.getByText('Confirm All Required Tasks',{exact:true}).click();
        assert.ok((await saved).ok());
        const model=await (await context.request.get(route)).json();
        assert.equal(model.audit.length,1);
        assert.equal(model.audit[0].actor,'administrator');
        assert.equal(model.audit[0].employeeId,initial.people[0].id);
        assert.equal(model.audit[0].tasks.length,3);
        const shared=await (await employee.request.get('/production-progress/'+batch)).json();
        assert.equal(shared.rows.filter(row=>row.status==='completed').length,3);
        assert.equal(shared.rows.find(row=>row.name==='Optional work').status==='completed',false);
        await page.goto('/admin.html#section=batches');
        const history=page.locator('#batchTrackerPanel');
        await history.getByRole('heading',{name:'Production Completion History'}).waitFor();
        await history.getByLabel('Product, batch ID or cook date').fill('64e690e0');
        await history.getByRole('button',{name:'Search',exact:true}).click();
        const entry=history.locator('.batch-tracker-card').filter({hasText:'Daytime Focus Micro Pump'});
        await entry.first().waitFor();
        await page.waitForFunction(()=>document.querySelectorAll('#batchTrackerPanel .batch-tracker-card').length===1);
        await entry.getByText('Production Checklist',{exact:true}).click();
        await entry.getByText('Confirmation and Correction History',{exact:true}).click();
        await entry.getByText(/administrator.*Prepare first/).waitFor();
        assert.equal(await entry.getByRole('button',{name:'Mark All Complete'}).count(),0);
        await context.close();
        await employee.close();
        console.log(location,authority,'administrative checklist passed');
      } finally {
        const exited=once(fixture.child,'exit');
        fixture.child.kill();
        await exited;
        await rm(dir,{recursive:true,force:true});
      }
    }
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
