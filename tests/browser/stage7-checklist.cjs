const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {DatabaseSync}=require('node:sqlite');
const {chromium,request}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {startFixture,configureChecklist}=require('./application-shell.cjs');
const id='64e690e0-64fc-4d51-9545-cda522edd7f8';
const url='/production-progress/'+id;
async function read(response) {
  assert.ok(response.ok(),await response.text());
  return response.json();
}
async function stop(fixture) {
  const exited=once(fixture.child,'exit');
  fixture.child.kill();
  await exited;
}
async function verify(directory,location,mode,browser) {
  let fixture=await startFixture(directory,location,mode,{permanent:true});
  const admin=await request.newContext({baseURL:fixture.baseURL});
  const employee=browser?await browser.newContext({baseURL:fixture.baseURL}):null;
  const worker=employee?.request ?? await request.newContext({baseURL:fixture.baseURL});
  const login=(client,role)=>client.post('/access',{data:{code:'synthetic-stage1-'+role}}).then(read);
  try {
    assert.equal((await worker.get('/daily-labor-overview')).status(),401);
    await login(admin,'admin');await login(worker,'employee');
    await configureChecklist(admin,{sequence:true});
    const [person]=await read(await worker.get('/production-labor/roster'));
    const before=await read(await worker.get(url));
    const [first,optional,direct,later]=before.rows;
    assert.deepEqual(direct.preceding.map(row=>row.id),[first.id]);
    assert.equal(first.sequenceStatus,'ready');
    assert.equal(direct.sequenceStatus,'pending');
    assert.equal((await worker.get('/admin/checklist-audit-status')).status(),403);
    const body={employeeId:person.id,requirementId:direct.id,revision:direct.revision,
      sequenceRevision:before.sequenceRevision,calendarRevision:before.calendarRevision,progress:100,requestId:randomUUID()};
    assert.equal((await worker.post(url,{data:body})).status(),409);
    if(mode==='split') {
      const db=new DatabaseSync(fixture.primary,{timeout:5000});
      db.exec("CREATE TRIGGER simulate_unavailable_audit BEFORE INSERT ON production_checklist_receipts BEGIN SELECT RAISE(ABORT,'audit offline'); END");
      db.close();
    }
    const data={...body,confirmedPreceding:[first.id]};
    if(employee) {
      const page=await employee.newPage();
      await page.goto('/');
      await page.waitForLoadState('networkidle');
      const panel=page.locator('#productionTracking');
      await panel.locator('[data-employee]').selectOption(String(person.id));
      await panel.locator('[data-target]').selectOption(id);
      await panel.locator("summary").getByText("Production Checklist",{exact:true}).click();
      const label=panel.locator('summary').getByText(/Counting.*Pending/);
      await label.click();
      await panel.getByRole('button',{name:'Confirm Requirement Complete'}).click();
      const dialog=panel.getByRole('dialog');
      await dialog.getByText('Prepare first',{exact:true}).waitFor();
      assert.equal(await dialog.getByText('Optional work',{exact:true}).count(),0);
      await dialog.getByRole('button',{name:'Cancel',exact:true}).click();
      assert.equal((await read(await worker.get(url))).rows[0].status,'ready');
      await panel.getByRole('button',{name:'Confirm Requirement Complete'}).click();
      const response=page.waitForResponse(r=>r.url().endsWith(url)&&r.request().method()==='POST');
      await dialog.getByRole('button',{name:'Confirm All as Complete'}).click();
      assert.ok((await response).ok());
    } else {
      const competing={...data,requestId:randomUUID()};
      const results=await Promise.all([worker.post(url,{data}),worker.post(url,{data:competing})]);
      assert.deepEqual(results.map(result=>result.status()).sort(),[200,409]);
      const winner=results[0].ok()?data:competing;
      assert.equal((await worker.post(url,{data:winner})).status(),200);
    }
    const after=await read(await worker.get(url));
    assert.deepEqual(after.rows.map(row=>row.sequenceStatus),['completed','ready','completed','ready']);
    const model=await read(await admin.get('/admin/outstanding-production/batches/'+id));
    assert.equal(model.progress.expected.actualSeconds,null);
    assert.equal(model.progress.requirements.find(row=>row.id===direct.id).remaining.seconds,0);
    assert.equal(model.batch.requirements.find(row=>row.id===direct.id).completion.confirmation,'direct');
    const employeeLabor=await read(await worker.get('/daily-labor-overview'));
    const capacity=await read(await admin.get('/admin/operations-overview/capacity'));
    assert.equal(employeeLabor.neededHours,capacity.data.scheduled);
    assert.equal(employeeLabor.availableHours,capacity.data.available);
    assert.equal(employeeLabor.cooks.find(row=>row.id===id).confirmed.count,2);
    const authority=new DatabaseSync(mode==='split'?fixture.shared:fixture.primary,{timeout:5000});
    const receipt=authority.prepare('SELECT payload FROM production_checklist_receipts').get();
    authority.close();
    const original=JSON.parse(receipt.payload);
    assert.equal(original.location,location);
    assert.equal(original.employeeId,person.id);
    assert.deepEqual(original.precedingTaskIds,[first.id]);
    if(mode==='split') {
      assert.equal((await read(await admin.get('/admin/checklist-audit-status'))).pending,1);
      await stop(fixture);
      fixture=await startFixture(directory,location,mode,{restart:true});
      const next=await request.newContext({baseURL:fixture.baseURL});
      try {
        await login(next,'admin');
        assert.equal((await read(await next.get('/admin/checklist-audit-status'))).pending,1);
        const db=new DatabaseSync(fixture.primary,{timeout:5000});
        try {
          db.exec('DROP TRIGGER simulate_unavailable_audit');
          for(let count=0;count<40;count++) {
            if((await read(await next.get('/admin/checklist-audit-status'))).pending===0)break;
            await new Promise(resolve=>setTimeout(resolve,200));
          }
          assert.equal((await read(await next.get('/admin/checklist-audit-status'))).pending,0);
          assert.equal(db.prepare('SELECT payload FROM production_checklist_receipts').get().payload,receipt.payload);
          assert.equal(db.prepare('SELECT recorded_at FROM production_checklist_observations').get().recorded_at,original.recordedAt);
        } finally {db.close();}
      } finally {await next.dispose();}
    }
    console.log(location,mode,'sequence, progress, and audit verified');
  } finally {
    await admin.dispose();
    if(employee) await employee.close();else await worker.dispose();
    await stop(fixture);
  }
}
(async()=>{
  const directory=await mkdtemp('/private/tmp/mt-stage7-sequence-');
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    await verify(directory,'IL','primary',browser);
    await verify(directory,'NY','split');
    await verify(directory,'NY','single');
  } finally {await browser.close();await rm(directory,{force:true,recursive:true});}
})().catch(error=>{console.error(error);process.exitCode=1;});
