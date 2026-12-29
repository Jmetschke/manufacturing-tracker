const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm,readFile}=require('node:fs/promises');
const {DatabaseSync}=require('node:sqlite');
const {randomUUID}=require('node:crypto');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
(async()=>{
 const browser=await (process.env.BROWSER_ENGINE==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));
 try{
  for(const [location,mode] of [['IL','primary'],['NY','split']]){
   const dir=await mkdtemp('/private/tmp/mt-historical-calculator-');
   let fixture=await startFixture(dir,location,mode,{permanent:true});
   try{
    let exited=once(fixture.child,'exit');fixture.child.kill();await exited;
    const db=new DatabaseSync(fixture.primary);
    const item=db.prepare("SELECT id,name FROM items WHERE name='Daytime Focus Micro Pump'").get();
    const task=db.prepare("SELECT id,name FROM tasks WHERE name='Packaging'").get();
    const empty=db.prepare('SELECT id,name FROM tasks WHERE id<>? ORDER BY id LIMIT 1').get(task.id);
    db.prepare('INSERT OR IGNORE INTO item_task_assignments(item_id,task_id) VALUES(?,?)').run(item.id,empty.id);
    const insert=db.prepare('INSERT INTO time_logs(item_id,task_id,employee,work_date,start_time,end_time,duration_seconds,quantity) VALUES(?,?,?,?,?,?,?,?)');
    insert.run(item.id,task.id,'Avery','2026-12-01','2026-12-01T08:00:00Z','2026-12-01T08:10:00Z',100,10);
    insert.run(item.id,task.id,'Morgan','2026-12-02','2026-12-02T08:00:00Z','2026-12-02T08:10:00Z',180,90);
    insert.run(item.id,task.id,'Avery','2026-12-03','2026-12-03T08:00:00Z',null,1000,500);
    insert.run(item.id,task.id,'Avery','2026-12-04','2026-12-04T08:00:00Z','2026-12-04T08:10:00Z',100,0);
    const logs=db.prepare('SELECT * FROM time_logs ORDER BY id').all();db.close();
    fixture=await startFixture(dir,location,mode,{permanent:true,restart:true});
    const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850},acceptDownloads:true});
    const worker=await browser.newContext({baseURL:fixture.baseURL});
    assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
    assert.ok((await worker.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
    assert.equal((await worker.request.get('/admin/historical-labor-calculator/records')).status(),403);
    const page=await admin.newPage();await page.goto('/admin.html#section=historicalLaborCalculator');
    const panel=page.locator('#historicalLaborCalculatorPanel');
    await panel.getByText('Historical Labor Calculator',{exact:true}).waitFor();
    await panel.getByLabel('Search production items').fill('Daytime');
    await panel.getByLabel('Production item',{exact:true}).selectOption(String(item.id));
    await panel.getByLabel('Search historical tasks').fill('Packaging');
    await panel.getByLabel('Historical task',{exact:true}).selectOption(String(task.id));
    await panel.getByLabel('Desired production quantity').fill('250');
    await panel.getByText('11 min 40 sec',{exact:true}).waitFor();
    await panel.getByText('2.8 sec / recorded unit',{exact:true}).waitFor();
    await panel.getByText(/Original recorded measurement basis is unknown/).waitFor();
    await panel.getByText('View contributing historical timing records',{exact:true}).click();
    assert.equal(await panel.locator('details table tbody tr').count(),2);
    await panel.getByLabel('Historical date from').fill('2026-12-02');
    await panel.getByLabel('Historical date through').fill('2026-12-02');
    await panel.getByRole('button',{name:'Apply filters'}).click();
    await panel.getByText('8 min 20 sec',{exact:true}).waitFor();
    await panel.getByLabel('Employee',{exact:true}).selectOption('Morgan');
    await panel.getByText('1 of 1 timing records · 1 eligible',{exact:true}).waitFor();
    await panel.getByLabel('Search timing records').fill('not found');
    await panel.getByText('No historical timing records match these filters.',{exact:true}).waitFor();
    await panel.getByLabel('Search timing records').fill('Morgan');
    await panel.getByRole('button',{name:'Production item',exact:true}).click();
    const download=page.waitForEvent('download');
    await panel.getByRole('button',{name:'Export filtered CSV'}).click();
    const csv=await readFile(await (await download).path(),'utf8');
    assert.match(csv,/Morgan/);assert.doesNotMatch(csv,/Avery/);assert.match(csv,/"180"/);
    await panel.getByLabel('Search historical tasks').fill('');
    await panel.getByLabel('Historical task',{exact:true}).selectOption(String(empty.id));
    await panel.getByText('No usable historical timing data is available for this selection.',{exact:true}).waitFor();
    for(const width of [320,390,768,1440]){await page.setViewportSize({width,height:850});assert.ok(await panel.locator('.historical-labor-card').first().evaluate(el=>el.getBoundingClientRect().width<=innerWidth));}
    assert.deepEqual(await (await admin.request.get('/admin/production-requirements/items/'+item.id+'/versions')).json(),[]);
    await page.goto('/admin.html#section=productionRequirements');await page.evaluate(id=>showAdminTab('productionRequirements',{itemId:id}),item.id);
    const requirements=page.locator('#productionRequirementsPanel');
    await requirements.getByText('Advanced profile configuration & history',{exact:true}).click();
    await requirements.getByRole('button',{name:'Start Standardized Process Draft'}).click();
    await requirements.getByLabel('Profile version history').waitFor({state:'attached'});
    assert.equal(await requirements.getByText('Historical Task Mapping',{exact:true}).count(),0);
    const versions=await(await admin.request.get('/admin/production-requirements/items/'+item.id+'/versions')).json();
    const draft=await(await admin.request.get('/admin/production-requirements/versions/'+versions[0].id)).json();
    const rejected=await admin.request.post('/admin/production-requirements/versions/'+draft.id+'/approve',{data:{revision:draft.revision,requirementId:draft.requirements[0].id,source:'mapped',reason:'Attempt retired source',requestId:randomUUID()}});
    assert.equal(rejected.status(),400);
    await admin.close();await worker.close();
    const after=new DatabaseSync(fixture.primary,{readOnly:true});assert.deepEqual(after.prepare('SELECT * FROM time_logs ORDER BY id').all(),logs);after.close();
    console.log(location,mode,'historical calculator weighted averages, missing data, date/employee filtering, CSV, admin permissions and independent standardized setup passed');
   }catch(error){console.error(fixture.getLog());throw error;}finally{if(fixture.child.exitCode===null){const exited=once(fixture.child,'exit');fixture.child.kill();await exited;}await rm(dir,{recursive:true,force:true});}
  }
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
