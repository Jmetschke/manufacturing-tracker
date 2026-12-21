const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
(async()=>{
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try{
    for(const [location,mode] of [['IL','primary'],['NY','split']]){
      const dir=await mkdtemp('/private/tmp/mt-rate-matching-');
      const fixture=await startFixture(dir,location,mode);
      try{
        const employee=await browser.newContext({baseURL:fixture.baseURL});
        assert.ok((await employee.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
        assert.equal((await employee.request.get('/admin/production-rate-matches')).status(),403);
        assert.equal((await employee.request.get('/admin/production-rate-review')).status(),403);
        await employee.close();
        const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:375,height:810}});
        assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
        const data=await admin.request.get('/admin/production-rate-matches');assert.ok(data.ok(),await data.text());
        assert.equal((await data.json()).local.location,location);
        assert.equal((await admin.request.get('/internal/production-rates/v1/catalog')).status(),404);
        const page=await admin.newPage();await page.goto('/admin.html#section=productionRequirements');
        await page.getByText('Cross-location configuration',{exact:true}).click();
        const matching=page.locator('details').filter({has:page.getByText('Cross-location Product and Task Matching',{exact:true})}).last();
        await matching.locator('summary').click();
        await matching.getByText(/Exchange disabled/).waitFor();
        assert.ok(await matching.getByRole('button',{name:'Refresh Peer Catalog'}).isDisabled());
        assert.equal(await matching.getByLabel('Relationship type').count(),0);
        assert.ok(await matching.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        const reviewResponse=await admin.request.get('/admin/production-rate-review');assert.ok(reviewResponse.ok(),await reviewResponse.text());
        assert.equal((await reviewResponse.json()).pending,0);
        const review=page.locator('#productionRequirementsPanel details').filter({has:page.locator('summary').filter({hasText:/^Average Review/})}).last();
        await review.locator(':scope > summary').click();await review.getByText('No pending replacement reviews.').waitFor();
        const identity={basis:'per-unit',unit:'piece'},current={source:'local_manual',origin:location,value:4};
        const proposed={source:'local_completed_batch',origin:location==='IL'?'NY':'IL',value:3,calculatedAt:'2026-12-18T18:00:00.000Z',sample:{batchCount:2,quantity:100,first:'2026-12-17',last:'2026-12-18'}};
        const entry={localKey:'synthetic-requirement',product:'Synthetic Product',requirement:'Packaging',task:'Counting',identity,original:current,effective:current,
          proposal:{current,proposed,token:'synthetic-token'}};
        await page.route('**/admin/production-rate-review',route=>route.fulfill({json:{location,enabled:true,cache:{fresh:true,retrievedAt:proposed.calculatedAt},pending:1,entries:[entry],history:[]}}));
        let submitted;
        await page.route('**/admin/production-rate-review/decision',route=>{submitted=route.request().postDataJSON();entry.proposal.deferred=true;return route.fulfill({json:{id:'synthetic-decision'}});});
        await review.getByRole('button',{name:'Refresh Average Review'}).click();
        await review.getByText(/Completed batches: 2/).waitFor();
        await review.getByLabel('Reviewing administrator').fill('Synthetic Reviewer');
        await review.getByRole('button',{name:'Decide Later'}).click();
        await review.getByText('Deferred for later review').waitFor();assert.equal(submitted.action,'defer');assert.equal(submitted.reviewer,'Synthetic Reviewer');
        assert.ok(await review.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await admin.close();console.log(location+' '+mode+' admin interface, employee permission and disabled exchange passed');
      }finally{const exited=once(fixture.child,'exit');fixture.child.kill();await exited;await rm(dir,{recursive:true,force:true});}
    }
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
