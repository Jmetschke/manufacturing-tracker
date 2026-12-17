const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const {startFixture,configureChecklist}=require('./application-shell.cjs');

(async()=>{
  const dir=await mkdtemp('/private/tmp/mt-7g-layout-');
  const fixture=await startFixture(dir,'IL','primary');
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    const context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1440,height:940}});
    const auth=await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}});
    assert.ok(auth.ok());
    const page=await context.newPage();
    await configureChecklist(context.request,{sequence:true});
    await page.goto('/admin.html#section=productionReadiness');
    await page.waitForLoadState('networkidle');
    const readiness=page.locator('#productionReadinessPanel');
    await readiness.getByText('Manufacturing products',{exact:true}).waitFor();
    await readiness.getByLabel('Search readiness products').fill('Daytime Focus');
    await readiness.getByText(/Daytime Focus Micro Pump.*required tasks/).waitFor();
    await readiness.getByText('Advanced Data Diagnostics',{exact:true}).click();
    await readiness.getByText('Export filtered CSV',{exact:true}).waitFor();
    await page.goto('/admin.html#section=productionPerformance');
    const performance=page.locator('#productionPerformancePanel');
    await performance.getByText('Completed production summary',{exact:true}).waitFor();
    await performance.getByText('Estimated vs actual by product',{exact:true}).waitFor();
    await performance.getByLabel('Date range').selectOption({label:'Today'});
    await performance.getByText(/Daytime Focus Micro Pump.*64e690e0/).waitFor();
    await performance.getByText('Advanced Filters',{exact:true}).click();
    await performance.getByLabel('Batch ID').fill('64e690e0');
    await performance.getByRole('button',{name:'Apply Performance Filters'}).click();
    await performance.getByText(/1 batches/).waitFor();
    await performance.getByRole('button',{name:'Reset Filters'}).click();
    assert.equal(await performance.getByLabel('Date range').inputValue(),'30');
    await page.setViewportSize({width:375,height:810});
    const overflow=await performance.evaluate(node=>({width:node.clientWidth,scroll:node.scrollWidth,items:[...node.querySelectorAll('*')].filter(el=>el.getBoundingClientRect().right>node.getBoundingClientRect().right+1).map(el=>[el.tagName,el.className,el.textContent.slice(0,40)]).slice(0,15)}));
    assert.ok(overflow.scroll<=overflow.width+1,JSON.stringify(overflow));
    console.log('Readiness filters, advanced diagnostics/CSV, performance presets and mobile cards passed.');
  } finally {
    await browser.close();
    const exited=once(fixture.child,'exit');
    fixture.child.kill();
    await exited;
    await rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
