const assert = require('node:assert/strict');
const { mkdtemp, writeFile, rm } = require('node:fs/promises');
const { once } = require('node:events');
const { chromium } = require(process.env.PLAYWRIGHT_MODULE || 'playwright-core');
const { startFixture } = require('./application-shell.cjs');
const workbook = require('../fixtures/delivery-workbook.cjs');
const { dropboxContentHash } = require('../../server/dropbox-client');

(async () => {
  const browser = await chromium.launch({ executablePath: process.env.CHROME_BIN });
  try {
    for (const [location, mode] of [['IL','primary'], ['NY','split']]) {
      const dir = await mkdtemp('/private/tmp/mt-dropbox-browser-');
      let fixture;
      try {
        const today = new Intl.DateTimeFormat('en-CA',{timeZone:'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(new Date());
        const header = ['STORE','DELIVERY DATE','PICK-UP TIME','DELIVERY TIME','DRIVERS','VAN'];
        const bytes = workbook([header,['Fixture Dropbox',today,'8AM','9AM','Driver','Van']]);
        const meta = {'.tag':'file',id:'id:fixture',name:'Delivery.xlsx',rev:'one',size:bytes.length,content_hash:dropboxContentHash(bytes)};
        const mock = dir+'/mock.cjs';
        await writeFile(mock, `
          const original=global.fetch;
          global.fetch=async(url,options)=>{
            if(String(url).includes('dropboxapi.com')){
              if(process.env.APP_LOCATION!=='IL')throw Error('New York must never call Dropbox');
              if(String(url).endsWith('/oauth2/token'))return Response.json({access_token:'synthetic',expires_in:3600});
              if(String(url).endsWith('/get_metadata'))return Response.json(${JSON.stringify(meta)});
              if(String(url).endsWith('/download'))return new Response(Buffer.from('${bytes.toString('base64')}','base64'),{headers:{'Dropbox-API-Result':JSON.stringify(${JSON.stringify(meta)})}});
              throw Error('Unexpected Dropbox route');
            }
            return original(url,options);
          };
        `);
        fixture=await startFixture(dir,location,mode,{extraEnv:{NODE_OPTIONS:'--require='+mock,DROPBOX_DELIVERY_SYNC_ENABLED:'true',
          DROPBOX_APP_KEY:'synthetic',DROPBOX_APP_SECRET:'synthetic',DROPBOX_REFRESH_TOKEN:'synthetic',
          DROPBOX_DELIVERY_FILE_ID:'id:fixture',DROPBOX_DELIVERY_TEAM_NAMESPACE:'1234',DROPBOX_DELIVERY_SETTLE_SECONDS:'5'}});
        const context=await browser.newContext({baseURL:fixture.baseURL});
        assert.ok((await context.request.post('/access',{data:{code:'synthetic-stage1-admin'}})).ok());
        const page=await context.newPage();
        await page.goto('/admin.html#section=deliveryAssignments');
        const panel=page.locator('#deliveryAssignmentsPanel');
        await panel.getByRole('heading',{name:'Delivery Assignments',exact:true}).waitFor();
        if(location==='IL'){
          await panel.getByRole('heading',{name:'Dropbox synchronization'}).waitFor();
          await panel.getByText('1 cards · 1 stops',{exact:true}).waitFor({timeout:25000});
          await panel.getByRole('button',{name:'Pause Automatic Sync'}).click();
          await panel.getByRole('button',{name:'Enable Automatic Sync'}).waitFor();
          const manual=workbook([header,['Fixture Manual',today,'8AM','9AM','Driver','Van']]);
          await panel.locator('input[type=file]').setInputFiles({name:'manual.xlsx',mimeType:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',buffer:manual});
          await panel.getByRole('button',{name:'Import Schedule'}).click();
          await panel.getByText('manual upload',{exact:true}).waitFor();
          await panel.getByRole('button',{name:'Sync Now'}).click();
          await panel.getByText('Manual schedule preserved.',{exact:false}).waitFor();
          const schedule=await (await context.request.get('/delivery-assignments')).json();
          assert.equal(schedule.assignments[0].stops[0].name,'Fixture Manual');
          await panel.getByRole('button',{name:'Enable Automatic Sync'}).click();
          await panel.getByRole('button',{name:'Pause Automatic Sync'}).waitFor();
          const employee=await browser.newContext({baseURL:fixture.baseURL});
          await employee.request.post('/access',{data:{code:'synthetic-stage1-employee'}});
          assert.equal((await employee.request.post('/admin/delivery-dropbox/sync')).status(),403);
          await employee.close();
        }else{
          assert.equal(await panel.getByRole('heading',{name:'Dropbox synchronization'}).count(),0);
          assert.equal((await context.request.get('/admin/delivery-dropbox')).status(),404);
          assert.ok(await panel.getByRole('button',{name:'Import Schedule'}).isVisible());
        }
        await context.close();console.log(location+' '+mode+' Dropbox workspace passed');
      }finally{
        if(fixture?.child.exitCode===null&&fixture.child.signalCode===null){const stopped=once(fixture.child,'exit');fixture.child.kill();await stopped;}
        await rm(dir,{recursive:true,force:true});
      }
    }
  }finally{await browser.close();}
})().catch(error=>{console.error(error);process.exitCode=1});
