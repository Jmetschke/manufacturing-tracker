const assert=require('node:assert/strict'),{once}=require('node:events'),{mkdtemp,rm}=require('node:fs/promises'),{DatabaseSync}=require('node:sqlite');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core'),{startFixture}=require('./application-shell.cjs');
const {batches,generatedTasks}=require('../../server/production-identity'),{projection}=require('../../server/shared-calendar');
const snapshot=require(process.env.MT_CURRENT_CALENDAR_FIXTURE);
const shift=(date,count)=>new Date(Date.parse(date)+count*86400000).toISOString().slice(0,10);
const engine=process.env.BROWSER_ENGINE||'chromium';
(async()=>{const browser=await(engine==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));try{
 for(const [location,mode] of [['IL','primary'],['NY','split']]){
  const dir=await mkdtemp('/private/tmp/mt-scheduling-completion-');let fixture;
  try{
   fixture=await startFixture(dir,location,mode,{permanent:true});const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;
   for(const file of [fixture.primary,fixture.shared]){const db=new DatabaseSync(file);try{
    const projected=mode==='primary'&&file===fixture.shared;db.exec('CREATE TABLE IF NOT EXISTS schedule_days(schedule_date TEXT PRIMARY KEY,tasks TEXT,updated_at TEXT)');db.exec('DELETE FROM schedule_days');
    for(const row of snapshot.rows)db.prepare('INSERT INTO schedule_days VALUES(?,?,?)').run(row.schedule_date,projected?projection(row.tasks):row.tasks,row.updated_at||row.schedule_date);
    if(db.prepare("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='production_checklist_receipts'").get()){
     const insert=db.prepare('INSERT OR IGNORE INTO production_checklist_receipts(location,operation_id,batch_id,recorded_at,payload,synchronized,attempts) VALUES (?,?,?,?,?,1,0)');
     for(const receipt of snapshot.receipts||[])insert.run(location,receipt.operationId,receipt.batchId,receipt.recordedAt,JSON.stringify({...receipt,location}));
    }
   }finally{db.close();}}
   fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
   let context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1440,height:900}});assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   const api=async(path,data,method=data?'POST':'GET')=>{const response=await context.request.fetch(path,{method,...(data?{data}:{})});assert.ok(response.ok(),await response.text());return response.json();};
   const today=(await api('/production-daily-work')).today,start=shift(today,-12),end=shift(today,14);
   const cards=(await api('/admin/outstanding-production/calendar-cards?from='+start+'&to='+end)).cards;
   const initial=cards.find(card=>card.product.includes('Sleep Chunk - 2pk')&&card.movable&&card.tasks.length===6&&card.tasks.every(task=>!task.completed))||
      cards.find(card=>card.permanent&&card.movable&&card.tasks.length===6&&card.tasks.every(task=>!task.completed)&&card.date<=today);
   assert.ok(initial,'Expected a real copied active standardized batch');
   const id=initial.batchId,detailPath='/admin/outstanding-production/batches/'+id+'/admin-completion';
   const before=await api(detailPath);assert.equal(before.batch.requirements.length,6);
   const firstTarget=initial.date===today?shift(today,-1):today,secondTarget=firstTarget===today?shift(today,-1):today,individualTarget=shift(today,1);
   let page=await context.newPage();const grid=page.locator('#adminCalendar');
   const cardAt=day=>grid.locator('[data-schedule-date="'+day+'"] [data-calendar-batch-id="'+id+'"]');
   const cellAt=day=>grid.locator('[data-schedule-date="'+day+'"]');
   async function range(date){await page.evaluate(day=>{adminCalendarStartDate=startOfWeek(new Date(day+'T12:00:00'));return loadAdminCalendar()},date);}
   await page.goto('/admin.html#section=calendar');await page.waitForLoadState('networkidle');
   await page.waitForFunction(()=>typeof startOfWeek==='function'&&typeof loadAdminCalendar==='function');
   await page.evaluate(()=>{
     const original=window.adminFetch;
     let release;const held=new Promise(resolve=>{release=resolve;});
     window.releaseCalendarDelivery=release;window.calendarDeliveryHeld=false;
     window.adminFetch=async (url,options)=>{
       if(String(url)==='/ordered-items'&&!window.calendarDeliveryHeld){
         window.calendarDeliveryHeld=true;await held;
         return new Response('[]',{status:200,headers:{'Content-Type':'application/json'}});
       }
       return original(url,options);
     };
   });
   await range(shift([initial.date,firstTarget,secondTarget].sort()[0],-7));
   await page.waitForFunction(()=>window.calendarDeliveryHeld);
   await cardAt(initial.date).getByRole('button',{name:'View Batch'}).waitFor();
   await cellAt(firstTarget).waitFor();
   async function drag(from,to,{delayed=false,confirm=true}={}){
     const card=cardAt(from),target=cellAt(to);await card.getByRole('button',{name:'View Batch'}).waitFor();
     await card.locator('strong').scrollIntoViewIfNeeded();
     const title=await card.locator('strong').boundingBox(),cell=await target.boundingBox();
     assert.ok(title&&cell);const x=title.x+Math.min(title.width/2,16),y=title.y+title.height/2,tx=cell.x+cell.width/2,ty=Math.max(cell.y+10,Math.min(y,cell.y+cell.height-10));
     const element=await card.elementHandle();
     assert.equal(await page.evaluate(({x,y})=>document.elementFromPoint(x,y)?.closest('[data-calendar-batch-id]')?.dataset.calendarBatchId,{x,y}),id);
     await page.mouse.move(x,y);await page.mouse.down();await page.mouse.move(x+20,y,{steps:5});
     await page.waitForFunction(()=>Boolean(calendarDraggedEvent));
     if(delayed){
       await page.evaluate(()=>window.releaseCalendarDelivery());await page.waitForTimeout(350);
       assert.ok(await element.evaluate(node=>node.isConnected),'Asynchronous delivery render detached the dragged card');
     }
     if(confirm)page.once('dialog',dialog=>dialog.accept());
     await page.mouse.move(tx,ty,{steps:14});await page.mouse.move(tx+1,ty,{steps:2});await page.mouse.up();
   }
   // The original bug destroyed this source element when delivery data arrived.
   const firstMove=page.waitForResponse(r=>r.url().endsWith('/production-rescheduling/apply'));firstMove.catch(()=>{});
   await drag(initial.date,firstTarget,{delayed:true});const moved=await firstMove;assert.ok(moved.ok(),await moved.text());assert.equal((await moved.json()).status,'done');
   await cardAt(firstTarget).getByRole('button',{name:'View Batch'}).waitFor();
   const afterMove=await api(detailPath),originalProcessIds=before.batch.requirements.map(req=>req.id);
   assert.deepEqual(afterMove.batch.requirements.map(req=>req.id),originalProcessIds);
   assert.ok(afterMove.batch.scheduledTasks.every(task=>task.date===firstTarget));
   // Enter completion and actual hours immediately after the persisted move.
   await cardAt(firstTarget).getByRole('button',{name:'View Batch'}).click();const modal=page.locator('#adminCalendarDayFocus');await modal.getByRole('button',{name:'Save completion and labor'}).waitFor();
   const cooking=modal.locator('.calendar-quick-task').filter({has:page.getByRole('checkbox',{name:'Cooking complete',exact:true})});await cooking.getByLabel('Cooking complete',{exact:true}).check();await cooking.getByLabel('Combined person-hours').fill('1.5');
   const completion=page.waitForResponse(r=>r.url().endsWith('/reconcile-completion')&&r.request().method()==='POST');await modal.getByRole('button',{name:'Save completion and labor'}).click();const saved=await completion;assert.ok(saved.ok(),await saved.text());const reconciled=await saved.json();assert.equal(reconciled.progress.expected.actualSeconds,5400);assert.equal(reconciled.batch.requirements.find(row=>row.processKey==='cooking').status,'completed');await modal.waitFor({state:'hidden'});
   const completedReceipt=reconciled.checklistConfirmations.at(-1),completedDate=reconciled.batch.scheduledTasks.find(task=>task.name==='Cooking').date;
   assert.equal(completedDate,firstTarget);
   // Move the same card again; completed cooking must stay behind.
   // Simulate a network loss after the move committed. The same operation
   // must be retriable without creating a second move or losing the saved work.
   await page.evaluate(()=>{
     const original=window.adminFetch;
     window.lostMovePayload=null;
     window.adminFetch=async (url,options)=>{
       const response=await original(url,options);
       if(String(url).endsWith('/production-rescheduling/apply')&&!window.lostMovePayload&&response.ok){
         window.lostMovePayload=JSON.parse(options.body);
         const result=await response.clone().json();
         if(result.status==='done')throw Error('Simulated lost response after the move committed');
       }
       return response;
     };
   });
   await drag(firstTarget,secondTarget);
   const retry=page.locator('#calendarForecastRetry').getByRole('button',{name:'Retry same move',exact:true});await retry.waitFor();const submitted=await page.evaluate(()=>window.lostMovePayload);assert.ok(submitted);
   const second=page.waitForResponse(r=>r.url().endsWith('/production-rescheduling/apply'));second.catch(()=>{});await retry.click();
   const secondResponse=await second;assert.ok(secondResponse.ok(),await secondResponse.text());const replay=await secondResponse.json();assert.equal(replay.status,'done');assert.equal(replay.replayed,true);assert.equal(secondResponse.request().postDataJSON().requestId,submitted.requestId);
   assert.equal((await api('/admin/production-rescheduling/history/'+id)).filter(row=>row.id===submitted.requestId).length,1);
   await cardAt(secondTarget).getByText('Packaging',{exact:true}).waitFor();
   const partial=await api(detailPath);assert.equal(partial.batch.scheduledTasks.find(task=>task.name==='Cooking').date,firstTarget);
   assert.ok(partial.batch.scheduledTasks.filter(task=>task.name!=='Cooking').every(task=>task.date===secondTarget));
   assert.equal(partial.batch.requirements.find(row=>row.processKey==='cooking').status,'completed');assert.equal(partial.progress.expected.actualSeconds,5400);assert.deepEqual(partial.checklistConfirmations.find(row=>row.operationId===completedReceipt.operationId),completedReceipt);
   // Independently reschedule Packaging using the actual modal control.
   await cardAt(secondTarget).getByRole('button',{name:'View Batch'}).click();await modal.getByText('Scheduling actions',{exact:true}).click();await modal.getByRole('button',{name:'Reschedule Task · Packaging',exact:true}).click();await modal.getByLabel('Task start date',{exact:true}).filter({visible:true}).fill(individualTarget);
   const individual=page.waitForResponse(r=>r.url().endsWith('/admin/schedule/generated-task-date'));await modal.getByRole('button',{name:'Save Task Date',exact:true}).filter({visible:true}).click();assert.ok((await individual).ok());await modal.waitFor({state:'hidden'});
   await cardAt(individualTarget).getByText('Packaging',{exact:true}).waitFor();
   const final=await api(detailPath);const taskDates=Object.fromEntries(final.batch.scheduledTasks.map(task=>[task.name,task.date]));
   assert.equal(taskDates.Cooking,firstTarget);assert.equal(taskDates.Packaging,individualTarget);assert.equal(taskDates.Sealed,secondTarget);assert.equal(final.progress.expected.actualSeconds,5400);
   // Fail an intentionally stale preview and verify the visible recovery control.
   await page.evaluate(day=>adminScheduleRevisions.set(day,'stale-test-revision'),secondTarget);
   const rejected=page.waitForResponse(r=>r.url().endsWith('/production-rescheduling/preview'));rejected.catch(()=>{});await drag(individualTarget,secondTarget,{confirm:false});assert.equal((await rejected).status(),409);
   await page.locator('#calendarForecastRetry').getByRole('button',{name:'Refresh calendar',exact:true}).waitFor();assert.match(await page.locator('#calendarForecastRetry').innerText(),/Refresh the calendar/);
   await page.locator('#calendarForecastRetry').getByRole('button',{name:'Refresh calendar',exact:true}).click();await cardAt(individualTarget).getByText('Packaging',{exact:true}).waitFor();
   assert.deepEqual(Object.fromEntries((await api(detailPath)).batch.scheduledTasks.map(task=>[task.name,task.date])),taskDates);
   // A completed process cannot be independently moved by a stale client.
   const sourceRow=(await api('/schedule?from='+final.batch.cookDate+'&to='+final.batch.cookDate))[0],cookingTask=final.batch.scheduledTasks.find(task=>task.name==='Cooking');
   const locked=await context.request.put('/admin/schedule/generated-task-date',{data:{sourceDate:final.batch.cookDate,newDate:secondTarget,batch_id:id,batch_task_id:cookingTask.taskId,base_revision:sourceRow.revision}});assert.equal(locked.status(),409);
   await page.reload();await range(shift(firstTarget,-7));await cardAt(firstTarget).getByText('Cooking',{exact:true}).waitFor();
   await cardAt(firstTarget).getByRole('button',{name:'View Batch'}).click();await modal.getByLabel('Cooking complete',{exact:true}).waitFor();assert.ok(await modal.getByLabel('Cooking complete',{exact:true}).isChecked());assert.equal(await modal.locator('.calendar-quick-task').filter({has:page.getByRole('checkbox',{name:'Cooking complete',exact:true})}).getByLabel('Combined person-hours').inputValue(),'1.5');
   await context.close();const exited=once(fixture.child,'exit');fixture.child.kill();await exited;
   fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});context=await browser.newContext({baseURL:fixture.baseURL});assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   const persisted=await api(detailPath);assert.deepEqual(Object.fromEntries(persisted.batch.scheduledTasks.map(task=>[task.name,task.date])),taskDates);assert.deepEqual(persisted.batch.requirements.map(req=>req.id),originalProcessIds);assert.equal(persisted.progress.expected.actualSeconds,5400);assert.deepEqual(persisted.checklistConfirmations.find(row=>row.operationId===completedReceipt.operationId),completedReceipt);
   const calendar=await api('/schedule?from='+shift(today,-15)+'&to='+shift(today,15));assert.equal(calendar.flatMap(row=>batches(JSON.parse(row.tasks))).filter(entry=>entry.batch.batch_id===id).length,1);assert.equal(calendar.flatMap(row=>generatedTasks(JSON.parse(row.tasks))).filter(({task})=>task.batch_id===id).length,6);
   if(mode==='split'){for(let attempt=0;attempt<30;attempt++){const status=await api('/admin/checklist-audit-status');if(!status.pending)break;await new Promise(r=>setTimeout(r,250));}assert.equal((await api('/admin/checklist-audit-status')).pending,0);}
   await context.close();console.log(engine+' '+location+'/'+mode+' current-calendar drag during delayed refresh, completion+hours, completed-date lock, independent move, stale error, refresh and restart passed');
  }finally{if(fixture&&fixture.child.exitCode===null&&fixture.child.signalCode===null){const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;}await rm(dir,{recursive:true,force:true});}
 }
}finally{await browser.close();}})().catch(error=>{console.error(error.message);process.exitCode=1});
