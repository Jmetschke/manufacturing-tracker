const assert=require('node:assert/strict');
const {once}=require('node:events');
const {mkdtemp,rm}=require('node:fs/promises');
const {randomUUID}=require('node:crypto');
const {chromium}=require(process.env.PLAYWRIGHT_MODULE||'playwright-core');
const {startFixture}=require('./application-shell.cjs');
(async()=>{
 const browser=await chromium.launch({executablePath:process.env.CHROME_BIN});
 try{for(const [location,mode] of [['IL','primary'],['NY','split']]){
  const directory=await mkdtemp('/private/tmp/mt-facility-');const fixture=await startFixture(directory,location,mode);
  try{
   const admin=await browser.newContext({baseURL:fixture.baseURL,viewport:{width:390,height:850}});
   assert.ok((await admin.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
   const employee=await browser.newContext({baseURL:fixture.baseURL});assert.ok((await employee.request.post('/access',{data:{code:'synthetic-stage1-employee'}})).ok());
   const root='/admin/production-capacity',day=new Intl.DateTimeFormat('en-CA',{timeZone:location==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
   assert.equal((await employee.request.get(root+'/facility-overrides')).status(),403);
   const availability=async()=>{const response=await admin.request.get(root+'/availability?from='+day+'&to='+day);assert.ok(response.ok(),await response.text());return response.json();};
   const before=await availability(),person=before.people.find(p=>p.active),body={employeeIds:[person.id],kind:'weekly',date:day,payload:Array.from({length:7},()=>({shifts:[{start:'07:00',end:'15:00'}]}))};
   const plan=await (await admin.request.post(root+'/availability/preview',{data:body})).json();assert.ok((await admin.request.post(root+'/availability',{data:{...body,token:plan.token,confirmed:true,requestId:randomUUID()}})).ok());
   const original=(await availability()).events;
   const page=await admin.newPage();await page.goto('/admin.html#section=employeeAvailability');
   const panel=page.locator('#employeeAvailabilityPanel');
   await panel.getByText('Facility Schedule Overrides',{exact:true}).click();
   await panel.getByLabel('Facility override type').selectOption('closed');
   await panel.getByRole('button',{name:'Preview Facility Override'}).click();
   await panel.getByLabel('Confirm facility override changes').check();await panel.getByRole('button',{name:'Save Facility Override'}).click();
   await panel.getByText(/Facility closed/).first().waitFor();
   const closed=await availability();assert.equal(closed.dates[0].employees.find(p=>p.id===person.id).net,0);
   assert.deepEqual(closed.events,original);
   const employeeOverview=await employee.request.get('/daily-labor-overview');assert.ok(employeeOverview.ok(),await employeeOverview.text());assert.equal((await employeeOverview.json()).availableHours,0);
   await panel.getByText('Facility Schedule Overrides',{exact:true}).click();
   await panel.getByRole('button',{name:'Remove Facility Override'}).click();
   await panel.getByLabel('Confirm facility override changes').check();await panel.getByRole('button',{name:'Delete Facility Override'}).click();
   await page.waitForTimeout(300);assert.equal((await availability()).dates[0].employees.find(p=>p.id===person.id).net,8);
   assert.ok(await panel.evaluate(el=>el.scrollWidth<=el.clientWidth+1));await page.setViewportSize({width:1440,height:900});
   await panel.getByText('Facility Schedule Overrides',{exact:true}).click();await panel.getByText('No facility overrides.').waitFor();
   await admin.close();await employee.close();console.log(location+' '+mode+' facility preview, confirmation, closure, employee overview, restoration and responsive interface passed');
  }finally{const exited=once(fixture.child,'exit');fixture.child.kill();await exited;await rm(directory,{recursive:true,force:true});}
 }}finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1;});
