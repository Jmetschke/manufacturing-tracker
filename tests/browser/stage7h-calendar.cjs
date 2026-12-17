const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
(async()=>{
  const directory=await mkdtemp('/private/tmp/mt-stage7h-calendar-');
  const fixture=await startFixture(directory,'IL','primary');
  const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
  try {
    const page=await browser.newPage();
    assert.ok((await page.request.post(fixture.baseURL+'/access',{data:{code:'synthetic-stage1-admin'}})).ok());
    await page.goto(fixture.baseURL+'/admin.html#section=calendar');
    const calendar=page.locator('#adminCalendar');
    const card=calendar.getByText(/Daytime Focus Micro Pump.*250 units/);
    await card.first().waitFor();
    for(const width of [375,390,768,1024,1280,1440]) {
      await page.setViewportSize({width,height:900});
      assert.ok(await calendar.evaluate(el=>el.scrollWidth<=el.clientWidth+1));
      assert.equal(await calendar.evaluate(el=>getComputedStyle(el).gridTemplateColumns.split(' ').length),width<=820?1:7);
    }
    await page.getByRole('button',{name:'Production Needs',exact:true}).click();
    await page.getByRole('dialog',{name:'Production Needs'}).waitFor();
    await page.getByRole('dialog',{name:'Production Needs'}).getByRole('button',{name:'Close'}).click();
    await page.getByLabel('Daily labor capacity').check();
    await calendar.locator('[data-capacity-calendar]').first().getByText(/scheduled.*available/).waitFor();
    await page.getByRole('button',{name:'Add Batch',exact:true}).click();
    await page.getByRole('heading',{name:'Edit Calendar Day'}).waitFor();
    assert.ok(await page.locator('#schedule_edit_date').inputValue());
    console.log('Compact calendar, six responsive widths, on-demand report and capacity, and Add Batch passed.');
  } finally {
    await browser.close();
    const exited=once(fixture.child,'exit');fixture.child.kill();await exited;
    await rm(directory,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
