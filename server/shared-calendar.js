const {createHash}=require('node:crypto');
const targetKey=url=>createHash('sha256').update(url||'').digest('hex');
// These compatibility fields are read by the two checked-in external planners.
const batchFields=['item','units','batch_id','quantityBasis','quantity_basis','checklist','completionPercent','percentComplete',
  'completionPercentage','progressPercent','progress','completedItems','completeItems','checkedItems','itemsComplete',
  'totalItems','checklistTotal','completionTotal','itemsTotal','checklistItems','completionItems','productionItems','tasks','steps'];
const checklistFields=['checklist','checklistItems','completionItems','productionItems','tasks','steps'];
const stateFields=['checked','isChecked','isComplete','completed','complete','done','value','status'];
function selectBatches(entries) {
  if(!Array.isArray(entries))return [];
  return entries.filter(entry=>entry!=null).map(entry=>{
    if(typeof entry==='string')return entry;
    const batch=fields(entry,batchFields);
    for(const key of checklistFields) {
      if(Array.isArray(batch[key]))batch[key]=select(batch[key],stateFields);
      else if(batch[key]&&typeof batch[key]==='object')batch[key]=Object.fromEntries(Object.entries(batch[key])
        .filter(([,value])=>typeof value==='boolean'||typeof value==='number'||
          typeof value==='string'&&/^(true|false|yes|no|1|0|checked|unchecked|complete|completed|incomplete|done)$/i.test(value)));
    }
    return batch;
  });
}
const eventFields=['id','date','title','days','times','location','company'];
const fields=(entry,keys)=>Object.fromEntries(keys.filter(key=>Object.hasOwn(entry,key)).map(key=>[key,entry[key]]));
const select=(entries,keys)=>Array.isArray(entries)?entries.filter(entry=>entry&&typeof entry==='object').map(entry=>fields(entry,keys)):[];
function projection(tasks) {
  const payload=JSON.parse(tasks||'{}');
  return JSON.stringify({
    batchHijnx:selectBatches(payload.batchHijnx),batchSb:selectBatches(payload.batchSb),
    events:select(payload.events,eventFields),tasks:select(Array.isArray(payload)?payload:payload.tasks,['text','days']),
    testPickups:select(payload.testPickups,['time','items'])
  });
}

function createSharedCalendar({primary,shared,url,allSql,getSql,runSql,withTransaction}) {
  let running=null,authorityId;
  const pending='SELECT schedule_date,generation,payload FROM shared_schedule_outbox WHERE generation>published ORDER BY schedule_date';
  async function initialize() {
    const marker=await getSql('SELECT target_key,authority_id FROM shared_schedule_authority WHERE id=1',[],primary)
      .catch(()=>null);
    if(marker?.target_key!==targetKey(url))throw new Error('Primary calendar authority requires a reviewed migration for this shared database.');
    authorityId=marker.authority_id;
    await runSql(`CREATE TABLE IF NOT EXISTS shared_schedule_outbox(
      schedule_date TEXT PRIMARY KEY,generation INTEGER NOT NULL,published INTEGER NOT NULL DEFAULT 0,payload TEXT NOT NULL)`,[],primary);
  }
  async function enqueue(previous,saved,tx) {
    const updated=projection(saved.tasks);
    if(updated===projection(previous?.tasks))return;
    await runSql(`INSERT INTO shared_schedule_outbox(schedule_date,generation,payload) VALUES (?,1,?)
      ON CONFLICT(schedule_date) DO UPDATE SET generation=generation+1,payload=excluded.payload`,
      [saved.schedule_date,updated],tx);
  }
  async function publish() {
    const rows=await allSql(pending,[],primary);
    if(!rows.length)return;
    await withTransaction(async tx=>{
      await runSql(`CREATE TABLE IF NOT EXISTS shared_schedule_publication(schedule_date TEXT PRIMARY KEY,
        generation INTEGER NOT NULL,target_key TEXT NOT NULL)`,[],tx);
      for(const row of rows) {
        const last=await getSql('SELECT generation,target_key FROM shared_schedule_publication WHERE schedule_date=?',[row.schedule_date],tx);
        if(last && last.target_key!==authorityId)throw new Error('Shared calendar publication belongs to a different authority.');
        if(last?.generation>=row.generation)continue;
        const current=await getSql('SELECT tasks FROM schedule_days WHERE schedule_date=?',[row.schedule_date],tx);
        const old=JSON.parse(current?.tasks||'{}');
        // Keep opaque legacy day fields already stored by the old architecture.
        const tasks=JSON.stringify({...(!Array.isArray(old)&&old),...JSON.parse(row.payload)});
        await runSql(`INSERT INTO schedule_days(schedule_date,tasks,updated_at) VALUES (?,?,datetime('now'))
          ON CONFLICT(schedule_date) DO UPDATE SET tasks=excluded.tasks,updated_at=excluded.updated_at`,[row.schedule_date,tasks],tx);
        await runSql(`INSERT INTO shared_schedule_publication VALUES (?,?,?)
          ON CONFLICT(schedule_date) DO UPDATE SET generation=excluded.generation`,[row.schedule_date,row.generation,authorityId],tx);
      }
    },shared);
    for(const row of rows)await runSql(`UPDATE shared_schedule_outbox SET published=MAX(published,?) WHERE schedule_date=?`,
      [row.generation,row.schedule_date],primary);
  }
  function flush() {
    if(!running)running=publish().finally(()=>{running=null;});
    return running;
  }
  async function status() {
    const rows=await allSql(pending,[],primary);
    return {stale:rows.length>0,pendingDates:rows.map(row=>row.schedule_date)};
  }
  return {initialize,enqueue,flush,status};
}
module.exports={createSharedCalendar,projection,targetKey};
