const assert=require('node:assert/strict');
const {randomUUID}=require('node:crypto');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
const widths=[1440,1280,1024,768,390,320];
const product='Daytime Focus Micro Pump';
async function verifyLayout(page,width){
  await page.setViewportSize({width,height:900});
  const layout=await page.locator('#scheduleEditor .batch-fields').evaluate(grid=>{
    const rect=element=>{const {x,y,width,height,right,bottom}=element.getBoundingClientRect();return {x,y,width,height,right,bottom};};
    const columns=[...grid.children].map(rect);
    return {grid:rect(grid),scroll:grid.scrollWidth,columns,cards:[...grid.querySelectorAll('.batch-row')].map(row=>{
      const header=row.querySelector('.batch-row-header'),actions=[...row.querySelectorAll('.batch-action')];
      return {card:rect(row),scroll:row.scrollWidth,header:rect(header),actions:actions.map(button=>({...rect(button),label:button.getAttribute('aria-label'),title:button.title})),
        product:rect(row.querySelector('.batch-input')),quantity:rect(row.querySelector('.batch-units')),checklist:rect(row.querySelector('.batch-checklist')),forecast:rect(row.querySelector('.card-forecast'))};
    })};
  });
  assert.ok(layout.grid.width>0&&layout.scroll<=layout.grid.width+2,JSON.stringify({width,layout}));
  const sideBySide=Math.abs(layout.columns[0].y-layout.columns[1].y)<2;
  if(layout.grid.width>=2*23*16+12)assert.ok(sideBySide,`Expected side by side at ${width}: ${JSON.stringify(layout.columns)}`);
  else assert.ok(!sideBySide,`Expected stacked at ${width}`);
  for(const card of layout.cards){
    assert.ok(card.scroll<=card.card.width+2,JSON.stringify({width,card}));
    assert.equal(card.actions.length,3);
    const [up,down,remove]=card.actions;
    assert.ok(up.width>=35&&down.width>=35&&remove.width>=35,JSON.stringify(card.actions));
    assert.ok(card.actions.every(row=>row.title&&row.label&&Math.abs(row.y-up.y)<1&&row.height<=45&&row.right<=card.card.right),JSON.stringify(card));
    assert.ok(up.x<down.x&&down.x<remove.x&&remove.right>=card.header.right-2,JSON.stringify(card.actions));
    assert.ok(card.header.bottom<=card.product.y+1&&Math.abs(card.product.y-card.quantity.y)<1);
    assert.ok(card.product.width>card.quantity.width&&card.quantity.width>=67,JSON.stringify({width,card}));
    assert.ok(card.checklist.y>=card.product.bottom-1&&card.forecast.y>=card.checklist.bottom-1);
  }
  console.log(`  ${width}px | ${sideBySide?'side by side':'stacked'} | ${layout.cards.length} cards | action size ${layout.cards[0].actions[0].width}px`);
}
async function standardProfile(admin){
  const request=async(path,data,method=data?'POST':'GET')=>{const response=await admin.request.fetch(path,{method,...(data?{data}:{})});assert.ok(response.ok(),await response.text());return response.json();};
  const root='/admin/production-requirements',catalog=await request(root),item=catalog.items.find(row=>row.name===product);
  let draft=await request(root+'/items/'+item.id+'/versions',{mode:'standardized',requestId:randomUUID()});
  const route=root+'/versions/'+draft.id,basis={unit:'piece',confirmed:true},conversion={method:'unit',factor:1,rounding:'exact',confirmed:true};
  draft=await request(route,{revision:draft.revision,config:{...draft.config,batchQuantity:250,batchBasis:basis,effectiveDate:'2026-01-01',processConfirmed:true,processReview:'Layout fixture'},requirements:draft.requirements.map(row=>({...row,disposition:row.processKey==='postCookingProcessing'?'excluded':'included',reviewed:true,reviewNote:'Layout fixture',taskBasis:basis,timingBasis:basis,outputBasis:basis,scheduleConversion:conversion,outputConversion:conversion,labor:{method:'quantity'},rateState:'unresolved',unresolvedReason:'Layout fixture'})),requestId:randomUUID()},'PUT');
  return request(route+'/publish',{revision:draft.revision,reason:'Layout fixture',requestId:randomUUID()});
}
async function verify(browser,engine,location,mode){
  const directory=await mkdtemp('/private/tmp/mt-batch-layout-');const fixture=await startFixture(directory,location,mode,{permanent:true});
  try{
    const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:1440,height:900}});
    assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
    const profile=await standardProfile(admin),day=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
    const schedule=async()=>{const response=await admin.request.get('/schedule?from='+day+'&to='+day);assert.ok(response.ok(),await response.text());return (await response.json())[0];};
    const original=JSON.parse((await schedule()).tasks);
    const page=await admin.newPage();await page.goto('/admin.html#section=calendar');await page.waitForLoadState('networkidle');
    const dateCell=page.locator(`[data-schedule-date="${day}"]`);
    try{await dateCell.getByRole('button',{name:'Edit Day',exact:true}).waitFor({timeout:10000});}
    catch{await page.evaluate(()=>showAdminTab('calendar'));}
    await dateCell.getByRole('button',{name:'Edit Day',exact:true}).click();
    const editor=page.locator('#scheduleEditor'),hi=editor.locator('#batchHijnxRows .batch-row'),sb=editor.locator('#batchSbRows .batch-row');
    await editor.getByRole('button',{name:'Add Hijnx Batch',exact:true}).click();
    await hi.last().getByLabel('Production item').selectOption({label:product});await hi.last().getByLabel('Batch quantity').fill('345');
    await hi.last().getByRole('button',{name:'Move batch up'}).click();assert.equal(await hi.nth(1).getByLabel('Batch quantity').inputValue(),'345');
    await hi.nth(1).getByRole('button',{name:'Move batch down'}).click();assert.equal(await hi.last().getByLabel('Batch quantity').inputValue(),'345');
    await sb.first().getByLabel('Production item').selectOption({index:1});await sb.first().getByLabel('Batch quantity').fill('100');
    await editor.getByRole('button',{name:'Add SB Batch',exact:true}).click();await sb.last().getByLabel('Production item').selectOption({index:2});await sb.last().getByLabel('Batch quantity').fill('200');
    await editor.getByRole('button',{name:'Add SB Batch',exact:true}).click();await sb.last().getByLabel('Production item').selectOption({index:3});await sb.last().getByLabel('Batch quantity').fill('300');
    await sb.last().getByRole('button',{name:'Move batch up'}).click();assert.equal(await sb.nth(1).getByLabel('Batch quantity').inputValue(),'300');
    page.once('dialog',dialog=>dialog.dismiss());await sb.nth(1).getByRole('button',{name:'Remove batch'}).click();assert.equal(await sb.count(),3);
    page.once('dialog',dialog=>dialog.accept());await sb.nth(1).getByRole('button',{name:'Remove batch'}).click();assert.equal(await sb.count(),2);
    await sb.last().getByRole('button',{name:'Move batch up'}).click();assert.equal(await sb.first().getByLabel('Batch quantity').inputValue(),'200');
    console.log(`${engine} ${location} ${mode}`);
    for(const width of widths)await verifyLayout(page,width);
    await page.setViewportSize({width:390,height:844});const forecast=hi.last().locator('.card-forecast');
    await forecast.locator('summary').click();await forecast.getByLabel('Published forecast profile').waitFor();assert.ok(await forecast.evaluate(node=>node.scrollWidth<=node.clientWidth+2));await forecast.locator('summary').click();
    const saved=page.waitForResponse(response=>response.request().method()==='PUT'&&response.url().endsWith('/admin/schedule/'+day));
    await editor.getByRole('button',{name:'Save Day',exact:true}).click();assert.ok((await saved).ok());await editor.waitFor({state:'hidden'});
    const current=JSON.parse((await schedule()).tasks);assert.equal(current.batchHijnx.length,3);assert.equal(current.batchSb.length,2);
    assert.deepEqual(current.batchHijnx.slice(0,2).map(row=>row.batch_id),original.batchHijnx.map(row=>row.batch_id));
    assert.equal(current.batchHijnx[2].units,'345');assert.equal(current.batchHijnx[2].processPlan.profileVersionId,profile.id);
    assert.deepEqual(current.batchSb.map(row=>row.units),['200','100']);assert.equal(current.processingTasks.filter(task=>task.batch_id===current.batchHijnx[2].batch_id).length,5);
    // Reopen the authoritative saved date and verify permanent identity and N/A representation.
    await dateCell.getByRole('button',{name:'Edit Day',exact:true}).click();
    assert.equal(await hi.last().getAttribute('data-batch-id'),current.batchHijnx[2].batch_id);
    assert.equal(await hi.last().locator('label[title="Not Applicable"]').count(),1);
    assert.ok(await hi.last().locator('.batch-checklist-input').first().isDisabled());
    await verifyLayout(page,390);
    await admin.close();console.log('  Add, cancel removal, remove, reorder, edit, save and reopen passed');
  }catch(error){console.error(fixture.getLog());throw error;}finally{const exited=once(fixture.child,'exit');fixture.child.kill();await exited;await rm(directory,{recursive:true,force:true});}
}
(async()=>{
  for(const [engine,type,options] of [['Chromium',chromium,{executablePath:process.env.CHROME_BIN}],['WebKit',webkit,{}]]){
    if(process.env.BROWSER_ENGINE&&process.env.BROWSER_ENGINE!==engine)continue;
    const browser=await type.launch(options);
    try{for(const [location,mode] of [['IL','primary'],['NY','split']])if(!process.env.BROWSER_LOCATION||process.env.BROWSER_LOCATION===location)await verify(browser,engine,location,mode);}finally{await browser.close();}
  }
})().catch(error=>{console.error(error);process.exitCode=1;});
