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
        await employee.close();
        const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:375,height:810}});
        assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
        const data=await admin.request.get('/admin/production-rate-matches');assert.ok(data.ok(),await data.text());
        assert.equal((await data.json()).local.location,location);
        assert.equal((await admin.request.get('/internal/production-rates/v1/catalog')).status(),404);
        const page=await admin.newPage();await page.goto('/admin.html#section=productionRequirements');
        const matching=page.locator('details').filter({has:page.getByText('Cross-location Product and Task Matching',{exact:true})});
        await matching.locator('summary').click();
        await matching.getByText(/Exchange disabled/).waitFor();
        assert.ok(await matching.getByRole('button',{name:'Refresh Peer Catalog'}).isDisabled());
        await matching.getByLabel('Relationship type').selectOption('task');
        assert.ok(await matching.getByLabel('Local entity').locator('option').count()>1);
        assert.ok(await matching.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
        await admin.close();console.log(location+' '+mode+' admin interface, employee permission and disabled exchange passed');
      }finally{const exited=once(fixture.child,'exit');fixture.child.kill();await exited;await rm(dir,{recursive:true,force:true});}
    }
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
