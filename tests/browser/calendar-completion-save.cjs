const assert=require('node:assert/strict'),fs=require('node:fs'),{mkdtemp,rm}=require('node:fs/promises'),{once}=require('node:events'),{DatabaseSync}=require('node:sqlite');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),{startFixture}=require('./application-shell.cjs'),{batches}=require('../../server/production-identity');
const copied=JSON.parse(fs.readFileSync(process.env.MT_TRANSITIONED_CALENDAR_FIXTURE,'utf8'));
const original=copied.rows.find(row=>batches(JSON.parse(row.tasks)).some(entry=>entry.name.includes('Sleep Chunk - 2pk')&&entry.batch.processPlan?.transition?.bulk));
const owner=batches(JSON.parse(original.tasks)).find(entry=>entry.name.includes('Sleep Chunk - 2pk'));
const assigned=JSON.parse(original.tasks).processingTasks.find(task=>task.batch_id===owner.batch.batch_id).scheduleDate;
const affected=process.env.MT_COMPLETION_AFFECTED_FIXTURE?JSON.parse(fs.readFileSync(process.env.MT_COMPLETION_AFFECTED_FIXTURE,'utf8')):null;
const names=['Cooking','Post Cooking Processing','Packaging','Sealed','Counted','Final Count in METRC'];
(async()=>{const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});try{
 for(const [location,mode] of [['IL','primary'],['NY','split']]){
  const dir=await mkdtemp('/private/tmp/mt-calendar-completion-save-');let fixture;
  try{
   fixture=await startFixture(dir,location,mode,{permanent:true});let stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;
   for(const file of [fixture.primary,fixture.shared]){const db=new DatabaseSync(file);db.exec('CREATE TABLE IF NOT EXISTS schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT,updated_at TEXT)');const insert=db.prepare('INSERT OR REPLACE INTO schedule_days VALUES(?,?,?)');insert.run(original.schedule_date,original.tasks,original.updated_at||original.schedule_date);
    for(const row of affected?.rows||[])insert.run(row.schedule_date,row.tasks,row.updated_at||row.schedule_date);
    if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='production_checklist_receipts'").get()){
      const audit=db.prepare('INSERT OR IGNORE INTO production_checklist_receipts (location,operation_id,batch_id,recorded_at,payload,synchronized,attempts) VALUES (?,?,?,?,?,1,0)');
      for(const receipt of affected?.receipts||[])audit.run(location,receipt.operationId,receipt.batchId,receipt.recordedAt,JSON.stringify({...receipt,location}));
    }db.close();}
   fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
   const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1360,height:900}}),worker=await browser.newContext({baseURL:fixture.baseURL});
   assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());assert.ok((await worker.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
   const api=async(path,data,method=data?'POST':'GET',client=admin.request)=>{const response=await client.fetch(path,{method,...(data?{data}:{})});assert.ok(response.ok(),await response.text());return response.json();};
   const today=(await api('/production-daily-work',null,'GET',worker.request)).today;
   const liveDay=(await api('/schedule?from='+today+'&to='+today))[0];
   const payload=liveDay?JSON.parse(liveDay.tasks):{batchHijnx:[],batchSb:[],tasks:[],processingTasks:[]};payload.batchHijnx.push({item:'Daytime Focus Micro Pump',units:'321',_newBatch:true});
   const saved=await api('/admin/schedule/'+today,{tasks:JSON.stringify(payload),base_revision:liveDay?.revision||'missing'},'PUT');
   const newBatch=JSON.parse(saved.tasks).batchHijnx.at(-1);assert.ok(newBatch.batch_id);assert.ok(newBatch.processPlan.provisional);
   const page=await admin.newPage();await page.goto('/admin.html#section=calendar');await page.locator('#adminCalendar [data-schedule-date]').first().waitFor();
   const modal=page.locator('#adminCalendarDayFocus'),labelOrId=id=>id===owner.batch.batch_id?'transitioned fixture':'new fixture';
   async function open(id,day){
     await page.evaluate(date=>{adminCalendarStartDate=startOfWeek(new Date(date+'T12:00:00'));return loadAdminCalendar()},day);
     const card=page.locator('[data-schedule-date="'+day+'"] [data-calendar-batch-id="'+id+'"]');await card.getByRole('button',{name:'View Batch'}).waitFor();await card.getByRole('button',{name:'View Batch'}).click();
     try{await modal.getByRole('button',{name:'Save completion and labor'}).waitFor({timeout:10000});}catch(error){console.error('Modal for',location,day,labelOrId(id),await modal.innerText());console.error(fixture.getLog());throw error;}assert.equal(await modal.locator('.calendar-quick-task').count(),6);
   }
   const row=name=>modal.locator('.calendar-quick-task').filter({has:page.getByRole('checkbox',{name:name+' complete',exact:true})});
   const completed=name=>row(name).getByRole('checkbox',{name:name+' complete',exact:true});const hours=name=>row(name).getByLabel('Combined person-hours');
   const saveButton=()=>modal.getByRole('button',{name:'Save completion and labor'});
   async function save(){const response=page.waitForResponse(r=>r.url().endsWith('/reconcile-completion')&&r.request().method()==='POST');await saveButton().click();const saved=await response;assert.ok(saved.ok(),await saved.text());const body=await saved.json(),sent=saved.request().postDataJSON();await modal.waitFor({state:'hidden'});return {body,sent};}
   for(const [id,day,label] of [[owner.batch.batch_id,assigned,'actual transitioned batch'],[newBatch.batch_id,today,'newly created batch']]){
    const detail='/admin/outstanding-production/batches/'+id+'/admin-completion',root='/admin/outstanding-production/batches/'+id;
    const before=await api(detail);assert.deepEqual(before.batch.requirements.map(req=>req.name),names);
    const initialReceipts=before.checklistConfirmations.length;
    await open(id,day);await completed('Cooking').check();const completion=await save();assert.equal(completion.body.batch.requirements[0].status,'completed');assert.equal(completion.body.checklistConfirmations.at(-1).laborEntries.length,0);
    await open(id,day);assert.ok(await completed('Cooking').isChecked());await hours('Packaging').fill('1.25');const labor=await save();assert.equal(labor.body.batch.requirements.find(req=>req.name==='Packaging').status,'ready');assert.equal(labor.body.progress.expected.actualSeconds,4500);assert.equal(labor.body.checklistConfirmations.at(-1).tasks.length,0);
    await open(id,day);assert.equal(await hours('Packaging').inputValue(),'1.25');await completed('Sealed').check();await hours('Sealed').fill('0.5');const both=await save();assert.equal(both.body.progress.expected.actualSeconds,6300);assert.equal(both.body.batch.requirements.find(req=>req.name==='Sealed').status,'completed');
    await page.reload();await open(id,day);assert.equal(await hours('Packaging').inputValue(),'1.25');assert.equal(await hours('Sealed').inputValue(),'0.5');assert.ok(await completed('Sealed').isChecked());
    await hours('Packaging').fill('1.75');await saveButton().click();const error=modal.locator('.completion-save-status.error');await error.waitFor();assert.match(await error.textContent(),/Enter a correction reason/);assert.equal(await hours('Packaging').inputValue(),'1.75');
    await modal.getByLabel('Correction reason / note').fill('Correct reviewed inclusive process hours');const corrected=await save();assert.equal(corrected.body.progress.expected.actualSeconds,8100);
    // A lost-response retry must return the existing receipt, without a second labor entry.
    const replay=await api(root+'/reconcile-completion',corrected.sent);assert.equal(replay.checklistConfirmations.length,initialReceipts+4);assert.equal(replay.progress.expected.actualSeconds,8100);
    const fresh=await api(detail);assert.equal(fresh.laborAllocation.rows.find(req=>req.name==='Packaging').reviewedTotalMs,6300000);assert.equal(fresh.laborAllocation.rows.find(req=>req.name==='Sealed').reviewedTotalMs,1800000);assert.equal(fresh.progress.expected.actualSeconds,8100);
    const check=await api('/production-progress/'+id,null,'GET',worker.request);assert.equal(check.rows.find(req=>req.name==='Cooking').status,'completed');assert.equal(check.rows.find(req=>req.name==='Sealed').status,'completed');assert.equal(check.rows.find(req=>req.name==='Packaging').status,'ready');
    const board=await api('/admin/outstanding-production?scope=all&q='+encodeURIComponent(id));assert.equal(board.rows[0].progress.expected.actualSeconds,8100);
    const daily=await api('/production-daily-work',null,'GET',worker.request);const dailyRow=daily.batches.find(batch=>batch.id===id);assert.ok(dailyRow&&dailyRow.started);assert.equal(dailyRow.complete,2);
    if(day===today){const work=await api('/admin/outstanding-production/today');const active=work.rows.find(batch=>batch.id===id);assert.ok(active);assert.ok(!active.due.includes(fresh.batch.requirements.find(req=>req.name==='Cooking').id));}
    await open(id,day);assert.equal(await hours('Packaging').inputValue(),'1.75');assert.ok(await completed('Sealed').isChecked());await modal.getByRole('button',{name:'Close',exact:true}).click();
    await page.goto('/admin.html#section=batches');await page.locator('#completionHistorySearch').fill(id);await page.locator('#batchTrackerPanel').getByRole('button',{name:'Search',exact:true}).click();
    const history=page.locator('#batchTrackerPanel [data-admin-production-checklist][data-batch-id="'+id+'"]');await history.locator('summary').first().click();
    const historyPackaging=history.locator('label').filter({hasText:'Packaging complete'}).locator('..');
    await historyPackaging.locator('details summary').click();assert.equal(await historyPackaging.getByLabel('Combined person-hours').inputValue(),'1.75');
    assert.ok(await history.getByText('Known combined actual labor · 2.25 person-hours (includes reviewed labor)',{exact:true}).isVisible());
    if(day===today){
      await page.goto('/admin.html#section=daily');await page.evaluate(batchId=>loadDailyReport(batchId),id);
      const dailyChecklist=page.locator('#dailyWorkingBatches [data-admin-production-checklist][data-batch-id="'+id+'"]');await dailyChecklist.getByRole('button',{name:'Save completion and labor'}).waitFor();
      assert.ok(await dailyChecklist.getByText('Known combined actual labor · 2.25 person-hours (includes reviewed labor)',{exact:true}).isVisible());
    }
    await page.goto('/admin.html#section=calendar');await page.locator('#adminCalendar [data-schedule-date]').first().waitFor();
    console.log(location+'/'+mode+' '+label+' completion-only, hours-only, combined save, correction, retry, refresh and labor totals passed');
   }
   if(affected){
    const historical=affected.rows.flatMap(row=>batches(JSON.parse(row.tasks)).filter(entry=>entry.name==='Alpha Chunk - 2pk').map(entry=>({entry,row})))[0];
    const id=historical.entry.batch.batch_id,day=JSON.parse(historical.row.tasks).processingTasks.find(task=>task.batch_id===id).scheduleDate;
    const before=await api('/admin/outstanding-production/batches/'+id+'/admin-completion');assert.equal(before.batch.requirements.filter(req=>req.status==='completed').length,6);assert.equal(before.checklistConfirmations.flatMap(receipt=>receipt.laborEntries||[]).length,0);
    await open(id,day);await hours('Cooking').fill('2');const after=await save();assert.equal(after.body.batch.requirements.filter(req=>req.status==='completed').length,6);assert.equal(after.body.progress.expected.actualSeconds,7200);assert.equal(after.body.checklistConfirmations.at(-1).tasks.length,0);
    console.log(location+'/'+mode+' actual completed Alpha Chunk batch: hours-only save preserved all six existing completion confirmations');
   }
   if(mode==='split'){for(let attempt=0;attempt<30;attempt++){const audit=await api('/admin/checklist-audit-status');if(audit.pending===0)break;await new Promise(resolve=>setTimeout(resolve,250));}assert.equal((await api('/admin/checklist-audit-status')).pending,0);}
   await admin.close();await worker.close();
  }finally{if(fixture){const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;}await rm(dir,{recursive:true,force:true});}
 }
}finally{await browser.close();}})().catch(error=>{console.error(error.message);process.exitCode=1});
