const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture,configureChecklist}=require('./application-shell.cjs');
const batchId='64e690e0-64fc-4d51-9545-cda522edd7f8';
(async()=>{
  const directory=await mkdtemp('/private/tmp/mt-stage7h-exceptions-');
  const fixture=await startFixture(directory,'IL','primary',{permanent:true});
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    const page=await browser.newPage({baseURL:fixture.baseURL,viewport:{width:390,height:820}});
    const http=page.request;
    assert.ok((await http.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
    await configureChecklist(http,{sequence:true});
    const root='/admin/outstanding-production';
    const detail=root+'/batches/'+batchId;
    const work='/admin/production-progress/'+batchId;
    const get=async(route)=>{
      const response=await http.get(route);assert.ok(response.ok(),await response.text());return response.json();
    };
    const post=async(route,data)=>{
      const response=await http.post(route,{data:{...data,requestId:randomUUID()}});
      assert.ok(response.ok(),await response.text());return response.json();
    };
    const initial=await get(work);
    const [first]=initial.rows;
    await post(work,{employeeId:initial.people[0].id,requirementId:first.id,revision:first.revision,progress:100,
      sequenceRevision:initial.sequenceRevision,calendarRevision:initial.calendarRevision});
    const model=await get(detail);
    const later=model.batch.requirements.find(req=>req.name==='Later work');
    const shift=n=>new Date(Date.parse(model.batch.cookDate)+n*86400000).toISOString().slice(0,10);
    await post(root+'/allocations',{batchId,snapshotId:model.batch.snapshotId,requirementId:later.id,workDate:shift(-2),
      hours:.25,override:'Synthetic prior date'});
    const before=(await get(root+'?workspace=exceptions')).rows.find(batch=>batch.id===batchId);
    assert.equal(before.exception.group,'overdue');
    assert.equal(before.exception.daysOverdue,2);
    assert.equal(before.exception.overdueCount,1);
    await page.goto('/admin.html#section=outstandingProduction');
    await page.getByRole('heading',{name:'Overdue production',exact:true}).waitFor();
    await page.getByText(/1 overdue requirements.*2 days overdue/).waitFor();
    await page.goto('/admin.html#section=calendar');
    await page.getByRole('button',{name:'Next 2 Weeks'}).waitFor();
    if(!await page.locator('[data-schedule-date="'+shift(-2)+'"]').count()) await page.getByRole('button',{name:'Previous 2 Weeks'}).click();
    const cell=page.locator('[data-schedule-date="'+shift(-2)+'"]');
    await cell.getByText(/Later work.*Daytime Focus Micro Pump/).waitFor();
    await cell.getByRole('button',{name:'Move Task',exact:true}).click();
    const dialog=page.getByRole('dialog').filter({has:page.getByRole('heading',{name:/Later work/})});
    await dialog.getByLabel('Work date').fill(shift(3));
    await dialog.getByLabel('Reviewed override reason').fill('Synthetic approved move');
    await dialog.getByRole('button',{name:'Preview Scheduling Impact'}).click();
    await dialog.getByRole('button',{name:'Save Reviewed Allocation'}).click();
    await dialog.waitFor({state:'hidden'});
    const after=(await get(root+'?workspace=exceptions')).rows.find(batch=>batch.id===batchId);
    assert.equal(after.exception.overdueCount,0);
    assert.equal(after.cookDate,model.batch.cookDate);
    const current=(await get(detail)).batch.requirements.find(req=>req.id===later.id).allocations[0];
    const history=await get('/admin/production-capacity/allocations/'+current.allocation_id+'/history');
    assert.deepEqual(new Set(history.map(row=>row.work_date)),new Set([shift(-2),shift(3)]));
    console.log('Overdue exception, active calendar task, mobile independent rescheduling and allocation history passed.');
  } finally {
    await browser.close();
    const exited=once(fixture.child,'exit');fixture.child.kill();await exited;
    await rm(directory,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
