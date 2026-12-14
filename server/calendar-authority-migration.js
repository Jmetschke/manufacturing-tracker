const {createHash}=require('node:crypto');
const {uuid,batches,generatedTasks}=require('./production-identity');
const checksum=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
function preview(primary,shared) {
  const map=rows=>new Map(rows.map(row=>[row.schedule_date,row]));
  const left=map(primary),right=map(shared);
  const dates=[...new Set([...left.keys(),...right.keys()])].sort();
  const rows=dates.map(date=>{
    const a=left.get(date)||null,b=right.get(date)||null;
    return {date,primary:a,shared:b,status:!a?'shared_only':!b?'primary_only':a.tasks===b.tasks?'same':'conflict'};
  });
  return {checksum:checksum(rows),rows};
}
function plan(report, reviewedChecksum, decisions) {
  if(report.checksum!==reviewedChecksum)throw new Error('Calendar content changed after preview. Review both stores again.');
  const conflicts=report.rows.filter(row=>row.status==='conflict');
  if(!decisions || Array.isArray(decisions)||typeof decisions!=='object' ||
      Object.keys(decisions).length!==conflicts.length ||
      conflicts.some(row=>!['primary','shared'].includes(decisions[row.date]))) {
    throw new Error('Choose primary or shared for each conflicting date. Both original rows will be archived.');
  }
  const ownership=new Map(),taskOwners=new Map();
  return report.rows.map(row=>{
    const selected=row[decisions[row.date]]||row.primary||row.shared;
    let payload;
    try { payload=JSON.parse(selected.tasks||'{}'); }
    catch {throw new Error('Invalid calendar JSON on '+row.date+'. Review the original without applying.');}
    if(!payload||typeof payload!=='object')throw new Error('Unexpected calendar JSON on '+row.date+'.');
    const entries=Object.fromEntries(['batchHijnx','batchSb','tasks','processingTasks'].map(key=>
      [key,Array.isArray(payload[key])?payload[key]:[]]));
    if(Array.isArray(payload))entries.tasks=payload;
    for(const {batch} of batches(entries))if(uuid(batch.batch_id)) {
      if(ownership.has(batch.batch_id))throw new Error('Duplicate permanent batch ID on '+ownership.get(batch.batch_id)+' and '+row.date+'. Resolve it before cutover.');
      ownership.set(batch.batch_id,row.date);
    }
    for(const {task} of generatedTasks(entries))if(uuid(task.batch_task_id)) {
      if(taskOwners.has(task.batch_task_id))throw new Error('Duplicate permanent task ID on '+taskOwners.get(task.batch_task_id)+' and '+row.date+'. Resolve it before cutover.');
      taskOwners.set(task.batch_task_id,row.date);
    }
    return {...row,selected};
  });
}
module.exports={preview,plan};
