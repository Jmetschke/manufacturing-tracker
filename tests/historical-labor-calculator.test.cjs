const {test}=require('node:test');
const assert=require('node:assert/strict');
const {DatabaseSync}=require('node:sqlite');
const {register,summarize}=require('../server/historical-labor-calculator');

test('historical calculator uses a quantity-weighted rate, preserving unknown records',()=>{
  const rows=[
    {ended:1,quantity:10,durationSeconds:100,workDate:'2026-12-01'},
    {ended:1,quantity:90,durationSeconds:180,workDate:'2026-12-02'},
    {ended:0,quantity:100,durationSeconds:1000,workDate:'2026-12-03'},
    {ended:1,quantity:0,durationSeconds:300,workDate:'2026-12-04'},
    {ended:1,quantity:null,durationSeconds:300,workDate:null},
    {ended:1,quantity:50,durationSeconds:null,workDate:'2026-12-05'}
  ];
  const result=summarize(rows,250);
  assert.deepEqual(result,{observations:2,excluded:4,recordedQuantity:100,recordedSeconds:280,secondsPerUnit:2.8,estimatedSeconds:700,first:'2026-12-01',last:'2026-12-02'});
  assert.equal(summarize(rows.slice(2),250).secondsPerUnit,null);
  assert.equal(summarize(rows,null).estimatedSeconds,null);
});
test('local calculator filters product, task, employee and dates with read-only authorization',async t=>{
  const db=new DatabaseSync(':memory:');t.after(()=>db.close());
  db.exec(`CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT);INSERT INTO items VALUES(1,'A'),(2,'B');
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,name TEXT);INSERT INTO tasks VALUES(1,'Packing'),(2,'Cooking');
    CREATE TABLE item_task_assignments(item_id INTEGER,task_id INTEGER);INSERT INTO item_task_assignments VALUES(1,2);
    CREATE TABLE time_logs(id INTEGER PRIMARY KEY,item_id INTEGER,task_id INTEGER,employee TEXT,work_date TEXT,quantity REAL,duration_seconds REAL,end_time TEXT);
    INSERT INTO time_logs VALUES(1,1,1,'Avery','2026-12-01',10,100,'done'),(2,1,1,'Morgan','2026-12-02',90,180,'done'),(3,1,1,'Avery','2026-12-03',0,100,'done'),(4,2,1,'Avery','2026-12-01',10,900,'done');
    CREATE TABLE production_historical_mapping_events(location TEXT,item_id INTEGER,task_id INTEGER,status TEXT,revision INTEGER,payload TEXT);`);
  db.prepare('INSERT INTO production_historical_mapping_events VALUES(?,?,?,?,?,?)').run('IL',1,1,'mapped',1,JSON.stringify({timingBasis:{unit:'bag',confirmed:true},sample:{first:'2026-12-01',last:'2026-12-02'}}));
  const routes=new Map(),app={get:(path,fn)=>routes.set(path,fn)};
  register(app,{allSql:async(sql,params=[])=>db.prepare(sql).all(...params),location:'IL',requireAdmin:(req,res)=>req.admin||(res.status(403).json({message:'Admin only'}),false)});
  const request=async(path,query={},admin=true)=>{
    const result={status:200};const response={set:()=>{},status(n){result.status=n;return this;},json(body){result.body=body;}};
    await routes.get('/admin/historical-labor-calculator'+path)({query,admin},response);return result;
  };
  const original=db.prepare('SELECT * FROM time_logs').all();
  assert.equal((await request('/records',{},false)).status,403);
  const catalog=(await request('/catalog')).body;assert.equal(catalog.location,'IL');assert.ok(catalog.pairs.some(row=>row.itemId===1&&row.taskId===2));
  const all=(await request('/records',{itemId:'1',taskId:'1',quantity:'250'})).body;
  assert.equal(all.summary.estimatedSeconds,700);assert.equal(all.records.length,3);assert.equal(all.reviewedBasis.unit,'bag');
  const filtered=(await request('/records',{itemId:'1',taskId:'1',from:'2026-12-02',to:'2026-12-02',employee:'Morgan',quantity:'250'})).body;
  assert.equal(filtered.summary.estimatedSeconds,500);assert.equal(filtered.summary.observations,1);
  assert.equal((await request('/records',{itemId:'1',taskId:'2'})).body.summary.secondsPerUnit,null);
  assert.equal((await request('/records',{from:'2026-12-02',to:'2026-12-01'})).status,400);
  assert.deepEqual(db.prepare('SELECT * FROM time_logs').all(),original);
});
