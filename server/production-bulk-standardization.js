const {randomUUID}=require('node:crypto');
const {batches,generatedTasks,resolveParent,uuid}=require('./production-identity');
const {allDays,activeDays,CUTOFF}=require('./legacy-task-archive');
const {PROCESSES,makePlan,provisionalPlan,attach,hash}=require('./standard-processes');
const {revision}=require('./calendar-store');
const fail=(message,status=400)=>Object.assign(Error(message),{status});

// Historical records remain attached to their original owner. The original date
// and task identities are retained even if the standardized batch later moves.
function inspect(rows,parse,profiles,products,aliases,today){
  const changes=[],counts={activeBatches:0,historicalBatches:0,legacyTasks:0,unlinkedTasks:0,schedulingConflicts:0,provisionalBatches:0,newIdentities:0};
  const conflicts=[];
  for(const row of rows){
    const payload=parse(row.tasks),owners=batches(payload),tasks=generatedTasks(payload);
    const retired=tasks.filter(({task})=>!task.processKey);
    for(const [index,task] of (payload.processingTasks||[]).entries())if(task&&!task.processKey&&!retired.some(record=>record.task===task))retired.push({field:'processingTasks',index,task});
    const decisions=[];
    for(const entry of owners){
      const linked=retired.filter(({task})=>resolveParent(task,owners)?.key===entry.key);
      if(entry.batch.processPlan||entry.batch.legacyProductionHistory)continue;
      const originalDates=[...new Set(linked.flatMap(({task})=>allDays(task,row.schedule_date).map(day=>day.date)))].sort();
      const remainingDates=[...new Set(linked.flatMap(({task})=>activeDays(task,row.schedule_date).map(day=>day.date)).filter(date=>date>CUTOFF))].sort();
      const completed=PROCESSES.every(process=>entry.batch.checklist?.[process.key]===true)&&linked.every(({task})=>task.completedDates?.length);
      const historical=row.schedule_date<today&&(completed||row.schedule_date<=CUTOFF&&!remainingDates.length);
      const effective=[row.schedule_date,today].sort().at(-1);
      const matching=products.filter(product=>product.name===entry.name||product.name===aliases[entry.name]);
      const product=matching.length===1?matching[0]:null;
      const profile=profiles.filter(version=>version.item_id===product?.id&&version.effective_date<=effective).sort((a,b)=>b.effective_date.localeCompare(a.effective_date)||b.version-a.version)[0]||null;
      const conflict=!historical&&(originalDates.length>1||linked.some(({task})=>!allDays(task,row.schedule_date).length));
      // A single surviving work date can be retained at batch level. Multiple
      // dates are retained as evidence and require explicit scheduling review.
      const plannedDate=remainingDates.length===1?remainingDates[0]:row.schedule_date;
      if(historical)counts.historicalBatches++;
      else{
        counts.activeBatches++;
        if(!profile)counts.provisionalBatches++;
        if(!uuid(entry.batch.batch_id))counts.newIdentities++;
        if(conflict){counts.schedulingConflicts++;conflicts.push({batchId:entry.batch.batch_id||null,product:entry.name,number:entry.index+1,ownerDate:row.schedule_date,originalDates,remainingDates,plannedDate});}
      }
      decisions.push({key:entry.key,linked,originalDates,remainingDates,plannedDate,historical,conflict,profile,product});
    }
    if(!decisions.length&&!retired.length)continue;
    counts.legacyTasks+=retired.length;
    counts.unlinkedTasks+=retired.filter(({task})=>!resolveParent(task,owners)).length;
    changes.push({row,payload,decisions,retired});
  }
  const token=hash([today,changes.map(({row,decisions})=>[row.schedule_date,revision(row),decisions.map(decision=>[decision.key,decision.historical,decision.plannedDate,decision.profile?.id||null,decision.product?.id||null])])]);
  return {changes,counts,conflicts,token,today};
}
function convert(change,operationId,recordedAt){
  const {row,payload,decisions,retired}=change;
  const owners=batches(payload), retiredSet=new Set(retired.map(({task})=>task));
  const originalOwners=new Map(owners.map(entry=>[entry.key,entry]));
  const unlinked=retired.filter(({task})=>!resolveParent(task,owners));
  // Preserve orphan records without inventing a parent.
  if(unlinked.length)payload.legacyUnlinkedTasks=[...(payload.legacyUnlinkedTasks||[]),...unlinked.map(({field,index,task})=>({field,index,task,ownerDate:row.schedule_date,operationId}))];
  for(const field of ['tasks','processingTasks'])payload[field]=(payload[field]||[]).filter(task=>!retiredSet.has(task));
  for(const decision of decisions){
    const entry=originalOwners.get(decision.key);
    const originalBatch=structuredClone(entry.batch);
    if(typeof entry.batch==='string'){entry.batch={item:entry.name};payload[entry.field][entry.index]=entry.batch;}
    const history={operationId,recordedAt,originalDate:row.schedule_date,originalBatch,originalTasks:decision.linked.map(({task,field,index})=>({field,index,task})),originalDates:decision.originalDates,remainingDates:decision.remainingDates,historical:decision.historical,schedulingConflict:decision.conflict,defaultWorksDate:decision.plannedDate};
    entry.batch.legacyProductionHistory=history;
    if(decision.historical)continue;
    if(!uuid(entry.batch.batch_id))entry.batch.batch_id=randomUUID();
    const plan=decision.profile?makePlan(decision.profile):provisionalPlan(decision.product?.id??null);
    plan.transition={bulk:true,requestId:operationId,recordedAt,originalDate:row.schedule_date,reviewedCompleted:[]};
    attach(payload,entry,plan,[],decision.plannedDate);
  }
  // If a previously standardized batch contains stale legacy assignments, keep
  // them in its historical evidence instead of letting them re-enter operations.
  for(const entry of owners.filter(owner=>owner.batch.processPlan&&!decisions.some(decision=>decision.key===owner.key))){
    const linked=retired.filter(({task})=>resolveParent(task,owners)?.key===entry.key);
    if(linked.length)entry.batch.legacyProductionHistory={...entry.batch.legacyProductionHistory,operationId,recordedAt,originalDate:row.schedule_date,originalTasks:[...(entry.batch.legacyProductionHistory?.originalTasks||[]),...linked.map(({field,index,task})=>({field,index,task}))]};
  }
  return JSON.stringify(payload);
}
function create({calendarStore,calendarDb,parse,allSql,getSql,runSql,profiles,aliases={},location='IL',requireAdmin,clock=()=>new Date()}){
  const select='SELECT schedule_date,tasks,updated_at FROM schedule_days ORDER BY schedule_date';
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:location==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock());
  async function initialize(){
    await runSql('CREATE TABLE IF NOT EXISTS production_bulk_standardization_events (location TEXT NOT NULL, operation_id TEXT NOT NULL, recorded_at TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(location,operation_id))',[],calendarDb);
    await runSql('CREATE TABLE IF NOT EXISTS production_bulk_standardization_source_rows (location TEXT NOT NULL, operation_id TEXT NOT NULL, schedule_date TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(location,operation_id,schedule_date))',[],calendarDb);
    for(const action of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_bulk_standardization_sources_no_${action.toLowerCase()} BEFORE ${action} ON production_bulk_standardization_source_rows BEGIN SELECT RAISE(ABORT,'Standardization history is immutable'); END`,[],calendarDb);
    for(const action of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_bulk_standardization_no_${action.toLowerCase()} BEFORE ${action} ON production_bulk_standardization_events BEGIN SELECT RAISE(ABORT,'Standardization history is immutable'); END`,[],calendarDb);
  }
  async function definitions(){
    const day=today();
    const rows=await allSql(select,[],calendarDb);
    const effective=[day,...rows.map(row=>row.schedule_date)].sort().at(-1);
    const [products,versions]=await Promise.all([allSql('SELECT id,name FROM items'),profiles.standardizedProfiles(effective,undefined,true)]);
    return {day,rows,products,versions};
  }
  const summarize=value=>({today:value.today,counts:value.counts,conflicts:value.conflicts,token:value.token});
  async function preview(){const {day,rows,products,versions}=await definitions();return summarize(inspect(rows,parse,versions,products,aliases,day));}
  async function apply(body){
    if(body.confirmed!==true||!uuid(body.operationId)||typeof body.token!=='string')throw fail('Confirm a reviewed bulk standardization preview.');
    const prior=await getSql('SELECT payload FROM production_bulk_standardization_events WHERE location=? AND operation_id=?',[location,body.operationId],calendarDb);
    if(prior){const receipt=JSON.parse(prior.payload);if(receipt.summary.token!==body.token)throw fail('Operation ID already used.',409);return receipt.summary;}
    const {day,products,versions}=await definitions();
    return calendarStore.archiveMany(async tx=>{
      const existing=await getSql('SELECT payload FROM production_bulk_standardization_events WHERE location=? AND operation_id=?',[location,body.operationId],tx);
      if(existing){const receipt=JSON.parse(existing.payload);if(receipt.summary.token!==body.token)throw fail('Operation ID already used.',409);return {rows:[],result:receipt.summary};}
      const value=inspect(await allSql(select,[],tx),parse,versions,products,aliases,day);
      if(value.token!==body.token)throw fail('Calendar or applicable product profiles changed. Review a fresh preview.',409);
      const recordedAt=clock().toISOString(),summary={...summarize(value),recordedAt,operationId:body.operationId};
      const rows=value.changes.map(change=>({previous:change.row,tasks:convert(change,body.operationId,recordedAt)}));
      // The authoritative calendar and original source evidence commit together.
      await runSql('INSERT INTO production_bulk_standardization_events VALUES (?,?,?,?)',[location,body.operationId,recordedAt,JSON.stringify({summary})],tx);
      for(const change of value.changes)await runSql('INSERT INTO production_bulk_standardization_source_rows VALUES (?,?,?,?)',[location,body.operationId,change.row.schedule_date,JSON.stringify(change.row)],tx);
      return {rows,result:summary};
    });
  }
  function register(app){
    for(const [method,path,handler] of [['get','preview',preview],['post','apply',req=>apply(req.body||{})]]){
      app[method]('/admin/production-bulk-standardization/'+path,async(req,res)=>{
        if(!requireAdmin(req,res))return;res.set('Cache-Control','no-store');
        try{res.json(await handler(req));}catch(error){console.error('Bulk standardization:',error.message);res.status(error.status||500).json({message:error.status?error.message:'Bulk standardization failed.'});}
      });
    }
  }
  return {initialize,register,preview,apply};
}
module.exports={inspect,convert,create};
