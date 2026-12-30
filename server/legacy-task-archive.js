const { createHash } = require('node:crypto');
const { batches, generatedTasks, resolveParent, uuid } = require('./production-identity');
const { revision } = require('./calendar-store');
const CUTOFF = '2026-12-15';
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const fail = (message,status=400) => Object.assign(new Error(message),{status});

// Date indexes are retained even when individual work days are archived.
function allDays(task, ownerDate) {
  if(Array.isArray(task.plannedLaborAllocations))return task.plannedLaborAllocations.map((row,dayIndex)=>({date:row.date,hours:row.seconds/3600,dayIndex}));
  const date = task.date || task.scheduleDate || (task.assignments?.length ? ownerDate : '');
  if (!/^\d{4}-\d{2}-\d{2}$/.test(date||'')) return [];
  const count=Math.max(1,Math.min(366,Math.trunc(Number(task.days)||1)));
  let day=new Date(date+'T00:00:00Z');
  if(!Number.isFinite(+day))return [];
  const result=[];
  while(result.length<count){
    if((task.standard||task.processKey)&&count===1||![0,6].includes(day.getUTCDay())){
      const dayIndex=result.length;
      const assignments=(task.assignments||[]).filter(row=>row.dayIndex===dayIndex);
      const hours=assignments.length?assignments.reduce((sum,row)=>sum+Math.max(0,Number(row.hours)||0),0):
        count===1&&Number(task.hours??task.totalHours)>0?Number(task.hours??task.totalHours):null;
      result.push({date:task.workDates?.[dayIndex]||day.toISOString().slice(0,10),hours,dayIndex});
    }
    day.setUTCDate(day.getUTCDate()+1);
  }
  return result;
}
function archived(task, day) {
  return !task.processKey&&!task.standard&&Boolean(task.legacyArchivedDays?.some(record=>record.dayIndex===day.dayIndex&&record.date===day.date));
}
function activeDays(task,ownerDate) {return allDays(task,ownerDate).filter(day=>!archived(task,day));}
function fullyArchived(task,ownerDate) {
  if(task.processKey||task.standard||!task.legacyArchivedDays?.length)return false;
  const days=allDays(task,ownerDate);
  return days.length>0&&days.every(day=>archived(task,day));
}
function archiveInfo(payload,entry,ownerDate) {
  const linked=generatedTasks(payload).filter(({task})=>resolveParent(task,batches(payload))?.key===entry.key);
  const archivedTasks=linked.filter(({task})=>!task.processKey&&task.legacyArchivedDays?.length);
  return {archivedTasks,allArchived:!entry.batch.processPlan&&linked.length>0&&linked.every(({task})=>fullyArchived(task,ownerDate)),
    assignmentCount:archivedTasks.reduce((sum,{task})=>sum+task.legacyArchivedDays.length,0)};
}

function plan(rows,parse) {
  const changes=[],counts={taskRecords:0,assignmentDays:0,batches:0,calendarDates:0,completedEvidenceDays:0,partialTasks:0,undated:0,unlinked:0,alreadyArchivedDays:0};
  const ownerKeys=new Set();
  for(const row of rows){
    const normalized=parse(row.tasks),owners=batches(normalized),records=[];
    const payload=JSON.parse(row.tasks);
    for(const {task,field,index} of generatedTasks(normalized)){
      const owner=resolveParent(task,owners);
      if(task.processKey||task.standard||owner?.batch.processPlan)continue;
      if(!owner){counts.unlinked++;continue;}
      const days=allDays(task,row.schedule_date);
      if(!days.length){counts.undated++;continue;}
      counts.alreadyArchivedDays+=days.filter(day=>day.date<=CUTOFF&&archived(task,day)).length;
      const eligible=days.filter(day=>day.date<=CUTOFF&&!archived(task,day));
      if(!eligible.length)continue;
      counts.taskRecords++;counts.assignmentDays+=eligible.length;
      counts.completedEvidenceDays+=eligible.filter(day=>(task.completedDates||[]).includes(day.date)).length;
      if(days.some(day=>day.date>CUTOFF&&!archived(task,day)))counts.partialTasks++;
      ownerKeys.add(owner.batch.batch_id||row.schedule_date+':'+owner.key);
      records.push({field,index,batchId:owner.batch.batch_id||null,batchKey:owner.key,taskId:task.batch_task_id||null,
        name:task.text,days:eligible.map(({date,dayIndex})=>({date,dayIndex}))});
    }
    if(records.length)changes.push({row,payload,records});
  }
  counts.batches=ownerKeys.size;counts.calendarDates=changes.length;
  const token=hash([CUTOFF,changes.map(change=>[change.row.schedule_date,revision(change.row),change.records])]);
  return {cutoff:CUTOFF,counts,changes,token};
}

function create({calendarStore,calendarDb,allSql,runSql,getSql,parse,requireAdmin,location='local',clock=()=>new Date()}){
  const select='SELECT schedule_date,tasks,updated_at FROM schedule_days ORDER BY schedule_date';
  async function initialize(){
    await runSql('CREATE TABLE IF NOT EXISTS production_legacy_task_archive_events (location TEXT NOT NULL, operation_id TEXT NOT NULL, recorded_at TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(location,operation_id))',[],calendarDb);
    for(const action of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_legacy_task_archive_no_${action.toLowerCase()} BEFORE ${action} ON production_legacy_task_archive_events BEGIN SELECT RAISE(ABORT,'Archive history is immutable'); END`,[],calendarDb);
  }
  async function preview(){
    const value=plan(await allSql(select,[],calendarDb),parse);
    return {cutoff:value.cutoff,counts:value.counts,token:value.token};
  }
  async function apply(body){
    if(body.confirmed!==true||!uuid(body.operationId)||typeof body.token!=='string')throw fail('Confirm the reviewed archive preview.');
    const digest=hash([body.token,body.operationId]);
    const prior=await getSql('SELECT payload FROM production_legacy_task_archive_events WHERE location=? AND operation_id=?',[location,body.operationId],calendarDb);
    if(prior){const saved=JSON.parse(prior.payload);if(saved.digest!==digest)throw fail('Archive operation ID already used.',409);return saved.summary;}
    return calendarStore.archiveMany(async tx=>{
      const replay=await getSql('SELECT payload FROM production_legacy_task_archive_events WHERE location=? AND operation_id=?',[location,body.operationId],tx);
      if(replay){const saved=JSON.parse(replay.payload);if(saved.digest!==digest)throw fail('Archive operation ID already used.',409);return {rows:[],result:saved.summary};}
      const value=plan(await allSql(select,[],tx),parse);
      if(value.token!==body.token)throw fail('Calendar assignments changed. Review a fresh archive preview.',409);
      const recordedAt=clock().toISOString(),evidence=[];
      const rows=value.changes.map(change=>{
        for(const record of change.records){
          const task=change.payload[record.field][record.index];
          evidence.push({...record,ownerDate:change.row.schedule_date,originalTask:structuredClone(task)});
          task.legacyArchivedDays=[...(task.legacyArchivedDays||[]),...record.days.map(day=>({...day,operationId:body.operationId,archivedAt:recordedAt}))];
        }
        // No batch or original task field is deleted or rewritten by the archive.
        return {previous:change.row,tasks:JSON.stringify(change.payload)};
      });
      const summary={operationId:body.operationId,cutoff:CUTOFF,counts:value.counts,recordedAt};
      await runSql('INSERT INTO production_legacy_task_archive_events VALUES (?,?,?,?)',
        [location,body.operationId,recordedAt,JSON.stringify({digest,summary,actor:'administrator',evidence})],tx);
      return {rows,result:summary};
    });
  }
  function register(app){
    const route=(method,path,handle)=>app[method]('/admin/legacy-task-archive'+path,async(req,res)=>{
      if(!requireAdmin(req,res))return;
      res.set('Cache-Control','no-store');
      try{res.json(await handle(req));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Legacy assignment archive could not be confirmed.'});}
    });
    route('get','/preview',preview);
    route('post','/apply',req=>apply(req.body||{}));
    route('get','/history',async()=> (await allSql('SELECT payload FROM production_legacy_task_archive_events WHERE location=? ORDER BY recorded_at DESC',[location],calendarDb)).map(row=>JSON.parse(row.payload).summary));
  }
  return {initialize,register,preview,apply};
}
module.exports={CUTOFF,allDays,activeDays,archived,fullyArchived,archiveInfo,plan,create};
