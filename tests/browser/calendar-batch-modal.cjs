const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');

(async()=>{
  const browser=await (process.env.BROWSER_ENGINE==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));
  try{
    for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]){
      const dir=await mkdtemp('/private/tmp/mt-batch-modal-');
      const fixture=await startFixture(dir,location,mode,{permanent:true});
      try{
        const context=await browser.newContext({baseURL:fixture.baseURL,timezoneId:'America/Los_Angeles',viewport:{width:390,height:850}});
        assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
        const api=async(path,data,method=data?'POST':'GET')=>{
          const response=await context.request.fetch(path,{method,...(data?{data}:{})});
          assert.ok(response.ok(),await response.text());return response.json();
        };
        const root='/admin/production-requirements',catalog=await api(root);
        const item=catalog.items.find(row=>row.name==='Daytime Focus Micro Pump');
        let profile=await api(root+'/items/'+item.id+'/versions',{mode:'standardized',requestId:randomUUID()});
        const route=root+'/versions/'+profile.id;
        const basis={unit:'piece',confirmed:true},conversion={method:'unit',factor:1,rounding:'exact',confirmed:true};
        profile=await api(route,{revision:profile.revision,config:{...profile.config,batchQuantity:250,batchBasis:basis,effectiveDate:'2026-01-01',processConfirmed:true,processReview:'Calendar preview fixture'},requirements:profile.requirements.map(row=>({...row,disposition:row.processKey==='cooking'?'included':'excluded',reviewed:true,reviewNote:'Reviewed fixture',taskBasis:basis,timingBasis:basis,outputBasis:basis,scheduleConversion:conversion,timingConversion:conversion,outputConversion:conversion,labor:{method:'fixed-batch'},rateState:'unresolved',processDependencies:[]})),requestId:randomUUID()},'PUT');
        const cooking=profile.requirements.find(row=>row.processKey==='cooking');
        profile=await api(route+'/approve',{revision:profile.revision,requirementId:cooking.id,source:'manual',seconds:7200,estimate:true,reason:'Synthetic planning estimate',requestId:randomUUID()});
        profile=await api(route+'/publish',{revision:profile.revision,reason:'Synthetic modal fixture',requestId:randomUUID()});
        const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
        const tomorrow=new Date(Date.parse(today)+2*86400000).toISOString().slice(0,10);
        const saved=await api('/admin/schedule/'+tomorrow,{base_revision:'missing',tasks:JSON.stringify({batchHijnx:[{item:item.name,units:'250',_newBatch:true}]})},'PUT');
        const future=JSON.parse(saved.tasks).batchHijnx[0];
        assert.equal(future.processPlan.profileVersionId,profile.id);
        const page=await context.newPage();
        await page.goto('/admin.html#section=calendar');await page.waitForLoadState('networkidle');
        const card=page.locator('.admin-calendar-day[data-schedule-date="'+tomorrow+'"] .admin-batch-item').filter({hasText:item.name});
        await card.waitFor();
        assert.equal(await page.locator('.calendar-quick-completion[data-batch-id="'+future.batch_id+'"]').count(),0);
        await card.click();
        const modal=page.locator('#adminCalendarDayFocus');
        await modal.getByText('Quantity: 250 piece',{exact:true}).waitFor();
        await modal.getByText('Estimated batch labor: 2 person-hours',{exact:true}).waitFor();
        assert.deepEqual(await modal.getByRole('button').filter({visible:true}).allTextContents(),['Close','Edit Batch']);
        assert.equal(await modal.locator('input[type=checkbox],input[type=number],[data-admin-production-checklist],.forecast-chip').count(),0);
        for(const width of [320,390,768,1280]){
          await page.setViewportSize({width,height:850});
          const box=await modal.locator('.calendar-focus-dialog').boundingBox();
          assert.ok(box.width<=width&&box.height<400,JSON.stringify(box));
        }
        assert.equal(await page.evaluate(()=>isFutureCalendarBatch('2026-12-23',new Date('2026-12-23T05:30:00Z'))),location==='IL');
        await modal.getByRole('button',{name:'Close',exact:true}).click();
        const current=page.locator('.admin-calendar-day[data-schedule-date="'+today+'"] .admin-batch-item').filter({hasText:item.name});
        await current.click();
        await modal.getByLabel('Cooking complete',{exact:true}).waitFor();
        assert.ok(await modal.getByLabel('Combined person-hours').count()>0);
        assert.equal(await modal.getByRole('button',{name:'Edit Batch'}).count(),1);
        await modal.getByRole('button',{name:'Close',exact:true}).click();
        await card.click();
        await modal.getByRole('button',{name:'Edit Batch',exact:true}).click();
        assert.ok(await page.locator('#scheduleEditor').evaluate(el=>el.classList.contains('active')));
        await context.close();
        console.log(location+' '+mode+' future summary, current checklist, local midnight, responsive sizing and edit navigation passed');
      }catch(error){console.error(fixture.getLog());throw error;}
      finally{const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;await rm(dir,{recursive:true,force:true});}
    }
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
