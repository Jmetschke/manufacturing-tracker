const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {startFixture}=require('./application-shell.cjs');

(async()=>{
  const dir=await mkdtemp('/private/tmp/mt-7g-layout-');
  const fixture=await startFixture(dir,'IL','primary');
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    const context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1440,height:940}});
    const auth=await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}});
    assert.ok(auth.ok());
    const page=await context.newPage();
    const date=new Date().toISOString().slice(0,10);
    const label='LongFixtureDescription'.repeat(9);
    const response=await context.request.post('/ordered-items',{data:{date_ordered:date,expected_delivery_date:date,
      item_name:label,item_supplier:label,department:'Fixture',package_qty:2}});
    assert.ok(response.ok(),await response.text());
    for(const [section,panel,ready] of [['ordered','orderedPanel','.ordered-review-card'],['itemTasks','itemTaskManagementPanel','.master-task-row']]) {
      await page.goto('/admin.html#section='+section);
      await page.waitForLoadState('networkidle');
      const workspace=page.locator('#'+panel+'.active');
      await workspace.locator(ready).first().waitFor();
      for(const width of [1440,1375,1280,1165,1024,934,821,768,600,390,375]) {
        await page.setViewportSize({width,height:940});
        const widths=await workspace.evaluate(node=>[node.scrollWidth,node.clientWidth,
          document.documentElement.scrollWidth,window.innerWidth]);
        if(widths[2]>widths[3]+1) console.log(await workspace.evaluate(node=>[...node.querySelectorAll('*')]
          .filter(el=>el.getBoundingClientRect().right>window.innerWidth)
          .slice(0,15).map(el=>[el.tagName,el.id,el.className,Math.round(el.getBoundingClientRect().right)])));
        assert.ok(widths[0]<=widths[1]+1 && widths[2]<=widths[3]+1,section+' '+width+': '+widths);
      }
    }
    console.log('Orders and catalog reflow passed at 11 widths.');
  } finally {
    await browser.close();
    const exited=once(fixture.child,'exit');
    fixture.child.kill();
    await exited;
    await rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
