const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {chromium,webkit}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
const root='/admin/production-capacity/availability';
const today=new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
const future=new Date(Date.parse(today)+21*86400000).toISOString().slice(0,10);
const week=Array.from({length:7},(_,i)=>i===1?{shifts:[{start:'08:00',end:'12:00'},{start:'13:00',end:'17:00'}],breaks:[{start:'10:00',end:'10:20'}],vault:{mode:'half'}}:
  i===2?{shifts:[{start:'18:00',end:'26:00'}]}:{shifts:[]});
async function get(client,date) {
  const r=await client.get(root+'?from='+date+'&to='+date);assert.ok(r.ok(),await r.text());return r.json();
}
async function save(client,employeeId,date,payload,kind='weekly') {
  const body={employeeIds:[employeeId],date,kind,payload};
  const preview=await client.post(root+'/preview',{data:body});assert.ok(preview.ok(),await preview.text());
  const plan=await preview.json();
  const result=await client.post(root,{data:{...body,token:plan.token,confirmed:true,requestId:randomUUID()}});
  assert.ok(result.ok(),await result.text());
}
(async()=>{
 const browser=await (process.env.BROWSER_ENGINE==='webkit'?webkit.launch():chromium.launch({executablePath:process.env.CHROME_BIN}));
 try{
  for(const [location,mode] of [['IL','primary'],['NY','split'],['NY','single']]){
   const directory=await mkdtemp('/private/tmp/mt-copy-availability-');
   const fixture=await startFixture(directory,location,mode,{permanent:true});
   try{
    const context=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850}});
    assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
    const guest=await browser.newContext({baseURL:fixture.baseURL});
    assert.ok((await guest.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
    assert.equal((await guest.request.get(root+'?from='+future+'&to='+future)).status(),403);
    const records=await get(context.request,future);
    const [source,destination]=records.people.filter(p=>p.active);
    assert.equal(records.events.filter(r=>r.employee_id===source.id&&r.kind==='weekly').length,0);
    await save(context.request,source.id,today,Array.from({length:7},()=>({shifts:[]})));
    await save(context.request,source.id,future,week);
    const old=Array.from({length:7},(_,i)=>i===1?{shifts:[{start:'09:00',end:'11:00'}]}:{shifts:[]});
    await save(context.request,destination.id,future,old);
    let before=await get(context.request,future);
    const page=await context.newPage();
    await page.goto('/admin.html#section=employeeAvailability');
    const panel=page.locator('#employeeAvailabilityPanel');
    await panel.getByLabel('Availability week containing').fill(future);
    const cell=panel.getByRole('button',{name:'Edit availability for '+destination.name+' on '+future});
    await cell.click();
    const dialog=page.locator('.availability-dialog');
    for(const width of [320,390,768,1024,1440]){
      await page.setViewportSize({width,height:850});
      const box=await dialog.boundingBox();
      assert.ok(box.x>=0&&box.x+box.width<=width+1,'Availability modal fits '+width+'px');
    }
    await page.setViewportSize({width:390,height:850});
    await dialog.getByLabel('Daily adjustment').selectOption('absent');
    await dialog.getByRole('button',{name:'Preview adjusted availability'}).click();
    await dialog.getByText('Effective available labor · 0 h').waitFor();
    await dialog.getByRole('button',{name:'Cancel'}).click();
    assert.deepEqual((await get(context.request,future)).events,before.events);
    await panel.getByLabel('Availability view').selectOption('monthly');
    await panel.locator('.availability-month button').filter({hasText:future}).click();
    await panel.getByRole('button',{name:'Edit availability for '+destination.name+' on '+future}).waitFor();
    await panel.getByLabel('Availability view').selectOption('weekly');
    const mondayDate=new Date(Date.parse(future)+((8-new Date(future).getUTCDay())%7)*86400000).toISOString().slice(0,10);
    await panel.getByLabel('Availability week containing').fill(mondayDate);
    const mondayCell=panel.getByRole('button',{name:'Edit availability for '+destination.name+' on '+mondayDate});
    await mondayCell.click();
    await dialog.getByLabel('Daily adjustment').selectOption('half');
    await dialog.getByLabel('Available portion').selectOption('second');
    await dialog.getByRole('button',{name:'Preview adjusted availability'}).click();
    await dialog.getByText('Effective available labor · 1 h').waitFor();
    await dialog.getByRole('button',{name:'Save Changes'}).click();
    await mondayCell.filter({hasText:'1 h'}).waitFor();
    await mondayCell.click();
    await dialog.getByLabel('Daily adjustment').selectOption('restore');
    await dialog.getByRole('button',{name:'Preview adjusted availability'}).click();
    await dialog.getByText('Effective available labor · 2 h').waitFor();
    await dialog.getByRole('button',{name:'Save Changes'}).click();
    await mondayCell.filter({hasText:'2 h'}).waitFor();
    await mondayCell.click();
    await dialog.getByLabel('Daily adjustment').selectOption('vault');
    await dialog.getByLabel('Work designation',{exact:true}).filter({visible:true}).selectOption('custom');
    await dialog.getByLabel('Vault hours',{exact:true}).filter({visible:true}).fill('0.75');
    await dialog.getByRole('button',{name:'Preview adjusted availability'}).click();
    await dialog.getByText('Effective available labor · 1.25 h').waitFor();
    await dialog.getByRole('button',{name:'Save Changes'}).click();
    await mondayCell.filter({hasText:'1.25 h'}).waitFor();
    assert.equal((await get(context.request,mondayDate)).dates[0].employees.find(row=>row.id===destination.id).vaultHours,.75);
    await mondayCell.click();await dialog.getByLabel('Daily adjustment').selectOption('restore');
    await dialog.getByRole('button',{name:'Preview adjusted availability'}).click();await dialog.getByRole('button',{name:'Save Changes'}).click();
    await mondayCell.filter({hasText:'2 h'}).waitFor();
    const totals=await panel.locator('.availability-totals').innerText();
    await panel.getByText(/Manage Visible Employees/).click();
    await panel.locator('.availability-visibility').getByLabel(source.name,{exact:true}).uncheck();
    await panel.getByText('Manage Visible Employees · 1 hidden').waitFor();
    assert.equal(await panel.getByRole('button',{name:'Edit availability for '+source.name+' on '+mondayDate}).count(),0);
    assert.equal(await panel.locator('.availability-totals').innerText(),totals);
    await page.reload();await panel.getByLabel('Availability week containing').fill(mondayDate);
    await panel.getByText('Manage Visible Employees · 1 hidden').waitFor();
    assert.equal(await panel.getByRole('button',{name:'Edit availability for '+source.name+' on '+mondayDate}).count(),0);
    await panel.getByText(/Manage Visible Employees/).click();await panel.getByRole('button',{name:'Show All Employees'}).click();
    await panel.getByRole('button',{name:'Edit availability for '+source.name+' on '+mondayDate}).waitFor();
    before=await get(context.request,future);

    await panel.getByText('Configure Weekly Schedules and Date Exceptions',{exact:true}).click();
    await panel.getByLabel('Employee schedule',{exact:true}).selectOption(String(destination.id));
    await panel.getByLabel('Effective or exception date').fill(future);
    await panel.getByText('Copy Schedule',{exact:true}).click();
    const sourceBox=panel.getByLabel('Copy schedule from employee');
    await sourceBox.selectOption(String(source.id));
    assert.equal(await sourceBox.locator('option[value="'+destination.id+'"]').count(),0);
    await panel.getByRole('button',{name:'Preview Copy Schedule'}).click();
    await panel.getByText(/08:00–12:00.*13:00–17:00/).waitFor();
    await panel.getByText(/18:00–26:00/).waitFor();
    await panel.getByRole('button',{name:'Cancel Copy'}).click();
    assert.deepEqual((await get(context.request,future)).events,before.events);
    await panel.getByRole('button',{name:'Preview Copy Schedule'}).click();
    await panel.getByRole('button',{name:'Use Copied Schedule'}).click();
    await panel.getByText('Confirm replacing the destination draft.',{exact:true}).waitFor();
    await panel.getByLabel('Confirm replacement of destination draft').check();
    await panel.getByRole('button',{name:'Use Copied Schedule'}).click();
    await panel.getByText(/Copied to draft/).waitFor();
    assert.deepEqual((await get(context.request,future)).events,before.events);
    const monday=panel.locator('details').filter({has:page.locator('summary').getByText('Monday',{exact:true})}).last();
    await monday.locator('summary').first().click();
    const starts=monday.getByLabel('Shift start',{exact:true});
    assert.equal(await starts.count(),2);
    await starts.first().selectOption('08:30');
    await panel.getByRole('button',{name:'Preview Availability Change'}).click();
    await panel.getByLabel('Confirm these employee availability changes').check();
    await panel.getByRole('button',{name:'Save Reviewed Availability'}).click();
    const after=await get(context.request,future);
    const latest=(events,person)=>events.find(r=>r.employee_id===person.id&&r.kind==='weekly'&&r.effective_date===future);
    assert.deepEqual(latest(after.events,source),latest(before.events,source));
    const saved=latest(after.events,destination).payload;
    assert.deepEqual(saved[1].shifts,[{start:'08:30',end:'12:00'},{start:'13:00',end:'17:00'}]);
    assert.deepEqual(saved[1].breaks,week[1].breaks);
    assert.deepEqual(saved[1].vault,week[1].vault);
    assert.deepEqual(saved[2].shifts,week[2].shifts);
    assert.equal(saved[0].shifts.length,0);
    const sourceException={mode:'replace',shifts:[{start:'08:00',end:'12:00'}],breakMinutes:20,vault:{mode:'custom',hours:1.5},
      employeeAbsent:true,absenceReason:'Source-only staffing record'};
    const destinationException={mode:'replace',shifts:[{start:'09:00',end:'15:00'}],driving:{mode:'custom',hours:1}};
    await save(context.request,source.id,future,sourceException,'exception');
    await save(context.request,destination.id,future,destinationException,'exception');
    const beforeException=await get(context.request,future);
    await page.reload();
    await panel.getByText('Configure Weekly Schedules and Date Exceptions',{exact:true}).click();
    await panel.getByLabel('Employee schedule',{exact:true}).selectOption(String(destination.id));
    await panel.getByLabel('Effective or exception date').fill(future);
    await panel.getByLabel('Availability record').selectOption('exception');
    await panel.getByText('Copy Schedule',{exact:true}).click();
    await sourceBox.selectOption(String(source.id));
    await panel.getByRole('button',{name:'Preview Copy Schedule'}).click();
    await panel.getByText(/Total break: 20 min/).waitFor();
    await panel.getByLabel('Confirm replacement of destination draft').check();
    await panel.getByRole('button',{name:'Use Copied Schedule'}).click();
    await panel.getByRole('button',{name:'Preview Availability Change'}).click();
    await panel.getByLabel('Confirm these employee availability changes').check();
    await panel.getByRole('button',{name:'Save Reviewed Availability'}).click();
    await panel.getByText('Loading availability…',{exact:true}).waitFor({state:'hidden'});
    const afterException=await get(context.request,future);
    const exception=(events,person)=>events.find(r=>r.employee_id===person.id&&r.kind==='exception'&&r.effective_date===future);
    assert.deepEqual(exception(afterException.events,source),exception(beforeException.events,source));
    const changed=exception(afterException.events,destination).payload;
    assert.deepEqual(changed.shifts,sourceException.shifts);
    assert.equal(changed.breakMinutes,20);
    assert.deepEqual(changed.driving,destinationException.driving);
    assert.deepEqual(changed.vault,sourceException.vault);
    assert.equal(changed.employeeAbsent,undefined);
    console.log(location,mode,'copy, confirmation, cancellation, draft edits, future schedules, date exceptions and source preservation passed');
    await guest.close();await context.close();
   }finally{
    const exited=once(fixture.child,'exit');fixture.child.kill();await exited;
    await rm(directory,{recursive:true,force:true});
   }
  }
 }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
