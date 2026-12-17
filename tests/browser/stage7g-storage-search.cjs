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
    const send=async(route,data)=>{
      const response=await context.request.post(route,{data});
      assert.ok(response.ok(),await response.text());
      return response.json();
    };
    const a=await send('/storage-locations',{name:'Training Rack Alpha'});
    const b=await send('/storage-locations',{name:'Training Rack Beta'});
    const day=new Date().toISOString().slice(0,10);
    await send('/storage-items',{location_id:a.id,items:[{item_name:'Fixture Tape',quantity:4,unit:'rolls',notes:'Drawer A'}]});
    const received=await send('/ordered-items/received',{date_ordered:day,expected_delivery_date:day,received_date:day,
      item_name:'Fixture Tape Wide',package_qty:2,units_per_package:6,item_supplier:'Training Supply',
      department:'Fixture',received_location:a.name,received_notes:'Moved rolls'});
    await send('/storage-items/delivery/'+received.ids[0]+'/move',{location_id:b.id});
    await page.goto('/admin.html#section=storage');
    await page.waitForLoadState('networkidle');
    await page.setViewportSize({width:375,height:810});
    const input=page.getByLabel('Inventory keyword');
    await input.fill('fIxTuRe Ta');
    await input.press('Enter');
    const modal=page.getByRole('dialog',{name:'Inventory Search Results'});
    await modal.getByText(/2 matching records · 2 locations/).waitFor();
    await modal.getByText('Needs classification',{exact:true}).first().waitFor();
    await modal.getByText('Training Rack Beta · 2 packages · 6 items per package',{exact:true}).waitFor();
    await modal.getByRole('button',{name:'View in Location: Fixture Tape Wide · Training Rack Beta'}).click();
    assert.equal(await modal.isVisible(),false);
    await page.locator('.storage-search-highlight').getByText('Fixture Tape Wide',{exact:true}).waitFor();
    await input.fill('Training Supply');
    await page.getByRole('button',{name:'Search',exact:true}).click();
    await modal.getByText(/1 matching records · 1 locations/).waitFor();
    await page.keyboard.press('Escape');
    await input.fill('not a matching record');
    await input.press('Enter');
    await modal.getByText('No current inventory matches this keyword.').waitFor();
    await modal.getByRole('button',{name:'Close Results'}).click();
    assert.equal(await modal.isVisible(),false);
    console.log('Storage search, transfers, case-insensitive partial matching, and modal navigation passed.');
  } finally {
    await browser.close();
    const exited=once(fixture.child,'exit');
    fixture.child.kill();
    await exited;
    await rm(dir,{recursive:true,force:true});
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
