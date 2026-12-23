const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { create, configuration } = require('../server/dropbox-delivery-sync');
const { createService, initialize } = require('../server/delivery-assignments');
const { createRefreshingClient } = require('../server/dropbox-client');

const env = {
  DROPBOX_DELIVERY_SYNC_ENABLED: 'true', DROPBOX_APP_KEY: 'synthetic', DROPBOX_APP_SECRET: 'synthetic',
  DROPBOX_REFRESH_TOKEN: 'synthetic', DROPBOX_DELIVERY_FILE_ID: 'id:synthetic',
  DROPBOX_DELIVERY_TEAM_NAMESPACE: '1234'
};
const header = ['STORE','DELIVERY DATE','PICK-UP TIME','DELIVERY TIME','DRIVERS','VAN'];
const rows = name => [header, [name,'2026-12-23','8AM','9AM','Driver','Van'],['Skipped','2026-12-23','','','','']];
async function fixture() {
  const db = new DatabaseSync(':memory:');
  const runSql = async (sql, values=[]) => db.prepare(sql).run(...values);
  const getSql = async (sql, values=[]) => db.prepare(sql).get(...values);
  const allSql = async (sql, values=[]) => db.prepare(sql).all(...values);
  let queue = Promise.resolve();
  const withTransaction = fn => {
    const task = queue.then(async () => {
      db.exec('BEGIN');
      try { const result=await fn(db); db.exec('COMMIT'); return result; }
      catch(error) { db.exec('ROLLBACK'); throw error; }
    });
    queue = task.catch(() => {});
    return task;
  };
  let revision='one', workbook=rows('Dropbox'), fail=false, downloads=0, requests=0, settle=async()=>{}, now=new Date('2026-12-23T15:00:00Z');
  const notified=[];
  const client = {
    async rpc(endpoint,args,root) {
      assert.equal(endpoint,'get_metadata');assert.equal(args.path,'id:synthetic');assert.equal(root.root,'1234');
      requests++;if(fail)throw Error('network failure');
      return {'.tag':'file',id:'id:synthetic',rev:revision};
    },
    async download() { downloads++; return Buffer.from(JSON.stringify(workbook)); }
  };
  const common={runSql,getSql,allSql,withTransaction,clock:()=>now};
  let sync;
  const delivery=createService({...common,readWorkbook:async bytes=>JSON.parse(bytes.toString()),cardsAdded:cards=>notified.push(...cards),
    recordManual:(tx,source)=>sync.recordManual(tx,source)});
  const instance=()=>create({...common,location:'IL',env,delivery,client,sleep:()=>settle()});
  sync=instance();await initialize(runSql);await sync.initialize();
  await runSql('INSERT INTO delivery_assignments(delivery_date,card) VALUES (?,?)',['2026-12-22',JSON.stringify({driver:'History',stops:[]})]);
  return {db,delivery,instance,sync,notified,revision:v=>revision=v,workbook:v=>workbook=v,fail:v=>fail=v,
    settle:fn=>settle=fn,advance:ms=>now=new Date(+now+ms),counts:()=>({downloads,requests}),manual:()=>delivery.manualImport(Buffer.from(JSON.stringify(rows('Manual')))),
    cards:()=>delivery.readSchedule(),close:()=>db.close()};
}

test('Illinois-only configuration and explicit disabled gate', async () => {
  assert.equal(configuration('NY',env),null);
  assert.equal(create({location:'NY',env}),null);
  assert.equal(configuration('IL',{}).enabled,false);
  assert.equal(configuration('IL',env).intervalMs,300000);
});

test('revision imports persist atomically, preserve past dates, and do not duplicate or re-download after restart', async () => {
  const f=await fixture();
  try {
    const status=await f.sync.sync();
    assert.equal(status.lastSource,'Dropbox');assert.deepEqual(status.counts,{cards:1,stops:1,missingDriver:1,conflictingDetails:0});
    assert.equal((await f.cards()).assignments.length,2);assert.equal(f.counts().downloads,1);
    const next=f.instance();await next.initialize();await next.sync(true);
    assert.equal(f.counts().downloads,1);assert.equal(f.notified.length,1);
    f.revision('two');f.workbook(rows('Updated'));await next.sync(true);
    assert.equal((await f.cards()).assignments[1].stops[0].name,'Updated');
    assert.equal((await f.cards()).assignments[0].driver,'History');assert.equal(f.notified.length,1);
    assert.equal(f.counts().downloads,2);
  }finally{f.close();}
});

test('manual upload is protected from unchanged revisions, including a first check after manual upload', async()=>{
  const f=await fixture();try{
    await f.manual();await f.sync.sync(true);
    assert.equal(f.counts().downloads,0);
    assert.equal((await f.cards()).assignments[1].stops[0].name,'Manual');
    f.revision('two');await f.sync.sync(true);assert.equal(f.counts().downloads,1);
    await f.manual();await f.sync.sync(true);assert.equal(f.counts().downloads,1);
    assert.equal((await f.sync.status()).lastSource,'manual upload');
    f.revision('three');await f.sync.sync(true);assert.equal(f.counts().downloads,2);
  }finally{f.close();}
});

test('concurrent checks use a persistent lease, and a manual upload during settling wins', async()=>{
  const f=await fixture();try{
    let resume,settled;
    const ready=new Promise(r=>settled=r);
    f.settle(()=>new Promise(r=>{resume=r;settled();}));
    const first=f.sync.sync(true);await ready;
    const second=f.instance();assert.equal((await second.sync(true)).busy,true);
    const same=f.sync.sync(true);
    await f.manual();resume();await Promise.all([first,same]);
    assert.equal((await f.cards()).assignments[1].stops[0].name,'Manual');
    assert.equal((await f.sync.status()).lastSource,'manual upload');
    assert.equal(f.counts().downloads,1);
  }finally{f.close();}
});

test('invalid workbooks, empty schedules, outages and active editing preserve prior assignments', async()=>{
  const f=await fixture();try{
    await f.sync.sync(true);const before=await f.cards();
    f.revision('two');f.workbook([['Invalid']]);assert.match((await f.sync.sync(true)).warning,/Missing delivery headers/);
    assert.deepEqual(await f.cards(),before);
    const checked=f.counts().downloads;f.advance(300000);await f.sync.sync();assert.equal(f.counts().downloads,checked);
    f.workbook([header]);assert.match((await f.sync.sync(true)).warning,/No valid deliveries/);
    assert.deepEqual(await f.cards(),before);
    f.fail(true);assert.equal((await f.sync.sync(true)).connection,'Unavailable');assert.deepEqual(await f.cards(),before);
    f.fail(false);f.workbook(rows('New'));f.settle(async()=>f.revision('three'));
    assert.match((await f.sync.sync(true)).warning,/still being edited/);assert.deepEqual(await f.cards(),before);
    f.settle(async()=>{});await f.sync.sync(true);assert.equal((await f.cards()).assignments[1].stops[0].name,'New');
  }finally{f.close();}
});

test('pause persists across restart, manual sync is available while paused, interval is enforced', async()=>{
  const f=await fixture();try{
    await f.sync.sync();const counts=f.counts();await f.sync.sync();assert.deepEqual(f.counts(),counts);
    await f.sync.toggle(false);const next=f.instance();await next.initialize();
    assert.equal((await next.status()).automatic,false);f.revision('two');f.advance(600000);
    await next.sync();assert.deepEqual(f.counts(),counts);
    await next.sync(true);assert.equal(f.counts().downloads,2);
    await next.toggle(true);assert.equal((await next.status()).automatic,true);
  }finally{f.close();}
});

test('expired access token refreshes once and cached token is reused', async()=>{
  let tokens=0, calls=0;
  const api=createRefreshingClient({key:'test',secret:'test',refreshToken:'test'},{
    fetcher:async(url,options)=>{
      if(url.endsWith('/oauth2/token'))return Response.json({access_token:'token'+(++tokens),expires_in:3600});
      calls++;if(options.headers.Authorization==='Bearer token1')return Response.json({error_summary:'expired_access_token/'},{status:401});
      return Response.json({rev:'one'});
    }
  });
  await api.rpc('get_metadata',{path:'id:synthetic'});await api.rpc('get_metadata',{path:'id:synthetic'});
  assert.equal(tokens,2);assert.equal(calls,3);
});
