const { chromium, devices } = require(process.env.MT_BROWSER_MODULE || 'playwright-core');
const { randomUUID } = require('node:crypto');
const assert = require('node:assert/strict');
const basis = unit => ({unit,confirmed:true});
const rule = (method,factor,rounding='exact') => ({method,factor,rounding,confirmed:true});
const centralToday=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).formatToParts(new Date());
const today=new Date(['year','month','day'].map(type=>centralToday.find(part=>part.type===type).value).join('-')+'T00:00:00Z');
const daysToFriday=(5-today.getUTCDay()+7)%7;
const day=offset=>new Date(today.getTime()+(daysToFriday+offset)*86400000).toISOString().slice(0,10);
const friday=day(0),monday=day(3),tuesday=day(4),wednesday=day(5);
(async () => {
  const browser = await chromium.launch({executablePath:process.env.MT_CHROME_PATH,headless:true});
  try {
    const baseURL=process.env.MT_RESCHEDULE_FIXTURE_URL;
    assert.ok(/^http:\/\/(localhost|127\.0\.0\.1):\d+$/.test(baseURL||''),
      'Provide the localhost URL of a fresh, disposable tracker fixture in MT_RESCHEDULE_FIXTURE_URL.');
    const endpoint='/admin/production-requirements';
    const guest=await browser.newContext({baseURL});
    await guest.request.post('/access',{data:{code:'phase-user'}});
    assert.equal((await guest.request.get('/ADMIN/outstanding-production/batches/x')).status(),403);
    const anonymous=await browser.newContext({baseURL});
    assert.equal((await anonymous.request.get('/production-progress/'+randomUUID())).status(),401);
    await anonymous.close();
    for(const viewport of [{viewport:{width:1440,height:900}},devices['iPhone 13']]) {
      const context=await browser.newContext({...viewport,baseURL});
      await context.request.post('/access',{data:{code:'phase-admin'}});
      const request=async (method,path,data)=>{
        const response=await context.request.fetch(endpoint+path,{method,data:data && {...data,requestId:randomUUID()}});
        const result=await response.json(); assert.ok(response.ok(),JSON.stringify(result)); return result;
      };
      const catalog=await request('GET','');
      const product=catalog.items.find(row=>row.name==='Space Chunk OG 1 chunk (pcs)');
      assert.ok(product);
      const versions=await request('GET','/items/'+product.id+'/versions');
      let profile;
      if(!versions.length){
        profile=await request('POST','/items/'+product.id+'/versions',{mode:'blank'});
        const config={batchQuantity:5000,batchBasis:basis('piece'),effectiveDate:day(-1),processConfirmed:true,processReview:'Fixture'};
        const reqs=[["Counting (5's)",5,4,'other: group'],["Bagging (20's)",20,8,'bag']].map(([name,group,seconds,output])=>{
          const task=catalog.tasks.find(task=>task.name===name);
          assert.equal(catalog.groupingSuggestions[task.id].groupSize,group);
          return { id:randomUUID(),name,phase:'Packaging',designation:'required',disposition:'included',reviewed:true,reviewNote:'Fixture',
            taskId:task.id,timingTaskId:task.id,handledPieceLabor:true,taskBasis:basis('piece'),timingBasis:basis('piece'),
            scheduleConversion:rule('unit',1),outputBasis:basis(output),outputSource:'handled',outputConversion:rule('group',group,'down'),
            labor:{method:'quantity'},seconds };
        });
        const path='/versions/'+profile.id;
        profile=await request('PUT',path,{revision:profile.revision,config,requirements:reqs});
        for(const req of reqs) profile=await request('POST',path+'/approve',{
          revision:profile.revision,requirementId:req.id,source:'manual',seconds:req.seconds,estimate:true,reason:'Fixture piece rate'
        });
        profile=await request('POST',path+'/publish',{revision:profile.revision,reason:'Fixture published'});
      } else profile=await request('GET','/versions/'+versions.find(row=>row.status==='published').id);
      const date=friday;
      const present=await (await context.request.get('/admin/production-forecasts/items/'+product.id+'/batches')).json();
      let batch=present[0];
      if(!batch){
        const response=await context.request.put('/admin/schedule/'+date,{data:{base_revision:'missing',tasks:JSON.stringify({batchHijnx:[{item:product.name,units:'5000'}]})}});
        assert.ok(response.ok(),await response.text());
        batch=(await (await context.request.get('/admin/production-forecasts/items/'+product.id+'/batches')).json())[0];
        const saved=await context.request.post('/admin/production-forecasts/batches/'+batch.id,{data:{
          versionId:profile.id,previousId:null,batchState:batch.state,basis:'piece',apply:[],skip:[],purpose:'Fixture',requestId:randomUUID()
        }});
        assert.ok(saved.ok(),await saved.text());
      }
      const mobile=viewport.viewport.width!==1440;
      if(!mobile) {
        const endpoint='/admin/outstanding-production/batches/'+batch.id;
        const load=async()=> {
          const response=await context.request.get(endpoint);
          assert.ok(response.ok(),await response.text());
          return response.json();
        };
        const model=await load();
        const bagging=model.batch.requirements.find(row=>row.name==="Bagging (20's)");
        const linked=await context.request.post(endpoint+'/review',{data:{
          requestId:randomUUID(),revision:bagging.review?.revision||0,requirementId:bagging.id,status:'ready',
          reason:'Verified fixture checklist relationship',checklistKey:'packaging'
        }});
        assert.ok(linked.ok(),await linked.text());
        const checklist='/schedule/batch-checklist';
        assert.equal((await guest.request.get(endpoint)).status(),403);
        for(const completed of [true,false]) {
          const [saved]=(await (await guest.request.get('/schedule?from='+date+'&to='+date)).json());
          const response=await guest.request.put(checklist,{data:{
            sourceDate:date,batch_id:batch.id,base_revision:saved.revision,key:'packaging',completed
          }});
          assert.ok(response.ok(),await response.text());
          assert.equal((await response.json()).checklistEvidencePending,undefined);
          const updated=await load();
          const step=updated.batch.requirements.find(row=>row.id===bagging.id);
          assert.equal(Boolean(step.completion),completed);
          assert.equal(Boolean(step.completion?.completedAt),completed);
          if(completed)assert.equal(step.completion.employeeId,null);
          assert.equal(updated.progress.confirmed.count,completed?1:0);
        }
      }

      if(!mobile && !(await (await context.request.get('/admin/outstanding-production/schedule?date='+monday)).json()).some(row=>row.batchId===batch.id)) {
        const forecast=await (await context.request.get('/admin/production-forecasts/batches/'+batch.id)).json();
        const snapshot=forecast.snapshots[0];
        const req=snapshot.estimate.rows[0];
        const allocation=await context.request.post('/admin/production-capacity/allocations',{data:{
          batchId:batch.id,snapshotId:snapshot.id,requirementId:req.id,workDate:monday,hours:2,requestId:randomUUID()
        }});
        assert.ok(allocation.ok(),await allocation.text());
      }
      if(!mobile) {
        const added=await context.request.post('/admin/employees',{data:{name:'Fixture Progress Employee'}});
        assert.ok(added.ok(),await added.text());
      }
      const page=await context.newPage();
      page.on('pageerror',error=>console.warn('Page error',error.message));
      page.setDefaultTimeout(10000);
      await page.goto('/admin.html#section=calendar');
      const activate=locator=>mobile ? locator.tap() : locator.click();
      const source=page.locator('[data-schedule-date="'+(mobile?monday:date)+'"]');
      await source.locator('.admin-batch-item[data-calendar-batch-id="'+batch.id+'"]').waitFor();
      if(mobile) {
        await activate(source.locator('[data-calendar-batch-id="'+batch.id+'"]').getByRole('button',{name:'View Batch',exact:true}));
        await activate(page.locator('#adminCalendarDayFocus').getByText('Scheduling actions',{exact:true}));
        await activate(page.locator('#adminCalendarDayFocus').getByRole('button',{name:'Move Cook',exact:true}));
        await page.getByLabel('New cook date').fill(wednesday);
        await activate(page.getByRole('button',{name:'Review Cook Move',exact:true}));
        await page.getByLabel('Rescheduling option').selectOption('B');
        await page.getByText('Keep current work date',{exact:true}).first().waitFor({state:'attached'});
      } else {
        const target=page.locator('[data-schedule-date="'+monday+'"]');
        const transfer=await page.evaluateHandle(()=>new DataTransfer());
        await source.locator('.admin-batch-item[data-calendar-batch-id="'+batch.id+'"]').dispatchEvent('dragstart',{dataTransfer:transfer});
        await target.dispatchEvent('dragover',{dataTransfer:transfer});
        await target.dispatchEvent('drop',{dataTransfer:transfer});
        await page.getByRole('heading',{name:'Review Production Cook Reschedule'}).waitFor();
        for(const day of ['Monday','Tuesday','Wednesday','Thursday','Friday']) await page.getByLabel(day,{exact:true}).check();
      }
      await activate(page.getByRole('button',{name:'Refresh Rescheduling Preview',exact:true}));
      const dialog=page.locator('#productionRescheduleDialog');
      if(!mobile) await page.waitForFunction(expected=>[...document.querySelectorAll('dialog input[type=date]')].some(input=>input.value===expected),tuesday);
      else await page.waitForFunction(()=>[...document.querySelectorAll('dialog select[aria-label^=Action]')].every(input=>input.value==='keep'));
      await page.getByLabel('I reviewed the proposed dates, capacity and scheduling warnings').check();
      await activate(page.getByRole('button',{name:'Confirm Cook Reschedule',exact:true}));
      await dialog.waitFor({state:'hidden'});
      const history=await (await context.request.get('/admin/production-rescheduling/history/'+batch.id)).json();
      assert.equal(history[0].target,mobile?wednesday:monday);
      assert.equal(history[0].status,'done');
      assert.equal(history[0].option,mobile?'B':'A');
      const scheduled=await (await context.request.get('/admin/outstanding-production/schedule?date='+tuesday)).json();
      assert.equal(scheduled.find(row=>row.batchId===batch.id).cookDate,history[0].target);
      if(process.env.MT_COOK_MOVE_ONLY==='1'){await context.close();continue;}
      const currentDay=page.locator('[data-schedule-date="'+history[0].target+'"]');
      await activate(currentDay.locator('.admin-calendar-date'));
      const card=page.locator('details').filter({has:page.locator('summary', {hasText:/^Manufacturing Progress$/})}).last();
      await activate(card.locator('summary').first());
      await card.getByText(/Confirmed 0 of 2 requirements/).waitFor();
      await activate(page.getByRole('button',{name:'Close',exact:true}).filter({visible:true}).last());
      await activate(page.getByRole('button',{name:'Production Performance',exact:true}));
      const dashboard=page.locator('#productionPerformancePanel');
      await dashboard.getByLabel('Cook date through').fill(history[0].target);
      await activate(dashboard.getByRole('button',{name:'Apply Performance Filters'}));
      await dashboard.getByText(/1 batches/).waitFor();
      await activate(dashboard.locator('summary',{hasText:'Requirement Performance and Attribution Coverage'}));
      await dashboard.getByText(/Completed comparable batches on this page/).waitFor();
      await activate(page.getByRole('button',{name:'Daily Report',exact:true}));
      const daily=page.locator('#dailyPanel');
      await activate(daily.locator('summary',{hasText:'Independently Scheduled Manufacturing Work'}));
      await daily.getByLabel('Manufacturing work date').fill(tuesday);
      await daily.getByText(/Requirement remaining/).waitFor();
      await activate(page.getByRole('button',{name:'Production Capacity',exact:true}));
      const capacity=page.locator('#productionCapacityPanel');
      await activate(capacity.locator('summary',{hasText:'Remaining Work and Future Allocations'}));
      await capacity.getByText(/Future coverage uses|No remaining work/).waitFor();
      if(mobile) {
        const employeeContext=await browser.newContext({...viewport,baseURL});
        await employeeContext.request.post('/access',{data:{code:'phase-user'}});
        const denied=await employeeContext.request.get('/admin/production-performance?from='+friday+'&to='+wednesday);
        assert.equal(denied.status(),403);
        const employeePage=await employeeContext.newPage();
        employeePage.setDefaultTimeout(10000);
        await employeePage.goto('/index.html');
        const panel=employeePage.locator('#productionTracking');
        await panel.locator('[data-employee]').selectOption({label:'Fixture Progress Employee'});
        await panel.locator('[data-target]').selectOption(batch.id);
        await panel.locator('summary',{hasText:'Manufacturing Requirements'}).tap();
        const count=panel.locator('details').filter({has:employeePage.locator('summary',{hasText:/^Packaging · Counting/})}).last();
        await count.locator('summary').tap();
        await count.getByLabel('Approximate progress').selectOption('25');
        await count.getByRole('button',{name:'Save Approximate Progress'}).tap();
        await panel.locator('summary',{hasText:/^Packaging · Counting.*partial/}).waitFor();
        const bag=panel.locator('details').filter({has:employeePage.locator('summary',{hasText:/^Packaging · Bagging/})}).last();
        await bag.locator('summary').tap();
        await bag.getByRole('button',{name:'Confirm Requirement Complete'}).tap();
        await panel.locator('summary',{hasText:/^Packaging · Bagging.*completed/}).waitFor();
        const refreshed=(await (await context.request.get('/admin/outstanding-production/batches/'+batch.id)).json()).progress;
        assert.equal(refreshed.confirmed.count,1);
        assert.ok(refreshed.requirements.find(row=>row.name.startsWith('Bagging')).completion.employeeId);
        await panel.locator('summary',{hasText:/^Packaging · Bagging.*completed/}).tap();
        await panel.getByRole('button',{name:'Correct Checklist Completion'}).tap();
        await panel.locator('summary',{hasText:/^Packaging · Bagging.*ready/}).waitFor();
        assert.equal((await (await context.request.get('/admin/outstanding-production/batches/'+batch.id)).json()).progress.confirmed.count,0);
        await employeeContext.close();
      }
      await context.close();
    }
    console.log(process.env.MT_COOK_MOVE_ONLY==='1'?'Passed desktop drag-and-drop and emulated iPhone Move Cook with retained allocation history.':'Passed desktop and emulated iPhone production card, performance, scheduling, plus direct-touch employee partial progress, completion and correction.');
  } finally { await browser.close(); }
})().catch(error=>{console.error(error);process.exitCode=1;});
