const legacyArchive=require('./legacy-task-archive');
const {randomUUID}=require('node:crypto');
const {uuid,batches,generatedTasks,resolveParent}=require('./production-identity');
const {revision}=require('./calendar-store');
const {makePlan,provisionalPlan,attach,hash,PROCESSES}=require('./standard-processes');
const {fail,text,date}=require('./production-requirement-config');

module.exports=function transitions({calendarStore,calendarRows,parse,profiles,allSql,runSql,getSql,calendarDatabase,location,capacity,requireAdmin,clock=()=>new Date()}){
  const site=location||'local';
  async function initialize(){
    await runSql(`CREATE TABLE IF NOT EXISTS production_process_transition_events(
      location TEXT NOT NULL, operation_id TEXT NOT NULL, batch_id TEXT NOT NULL, recorded_at TEXT NOT NULL,
      calendar_revision TEXT NOT NULL, payload TEXT NOT NULL, PRIMARY KEY(location,operation_id))`,[],calendarDatabase);
    for(const operation of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_process_transition_no_${operation.toLowerCase()} BEFORE ${operation} ON production_process_transition_events BEGIN SELECT RAISE(ABORT,'Transition history is retained'); END`,[],calendarDatabase);
  }
  async function commit(record,saved,tx){
    const result=await runSql('INSERT INTO production_process_transition_events VALUES (?,?,?,?,?,?)',[site,record.requestId,record.batchId,record.recordedAt,saved.revision,JSON.stringify(record)],tx);
    if(result.changes!==1)throw fail('Transition receipt was not saved.',409);
  }
  async function history(id){
    if(!uuid(id))throw fail('Choose a permanent production batch.');
    return (await allSql('SELECT payload,calendar_revision FROM production_process_transition_events WHERE location=? AND batch_id=? ORDER BY recorded_at',[site,id],calendarDatabase)).map(row=>({...JSON.parse(row.payload),calendarRevision:row.calendar_revision}));
  }
  async function locate(id){
    if(!uuid(id))throw fail('Choose an existing permanent batch.');
    const matches=(await calendarRows()).flatMap(row=>batches(parse(row.tasks)).filter(entry=>entry.batch.batch_id===id).map(entry=>({row,entry})));
    if(matches.length!==1)throw fail('A unique calendar batch is required.',409);
    return matches[0];
  }
  async function preview(id,body){
    const {row,entry}=await locate(id),payload=parse(row.tasks);
    if(legacyArchive.archiveInfo(payload,entry,row.schedule_date).allArchived)throw fail('Archived historical assignments retain their original representation.',409);
    if(entry.batch.processPlan&&!entry.batch.processPlan.provisional)throw fail('This batch already has a reviewed standardized process plan.',409);
    const products=(await allSql('SELECT id,name FROM items')).filter(product=>profiles.matchesProduct(entry.name,product.name));
    const product=products.length===1?products[0]:null;
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:site==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock());
    const active=await profiles.standardizedProfiles([row.schedule_date,today].sort().at(-1));
    const available=active.filter(profile=>product&&profile.item_id===product.id);
    const version=available.find(profile=>profile.id===body.versionId);
    if(body.versionId&&!version)throw fail('Choose an effective published standardized profile for this batch.');
    if(!version&&(available.length||entry.batch.processPlan?.provisional))throw fail('Select the published standardized product profile.');
    const tasks=generatedTasks(payload).filter(({task})=>resolveParent(task,batches(payload))?.key===entry.key).map(({task})=>task);
    if(PROCESSES.every(process=>entry.batch.checklist?.[process.key])&&tasks.every(task=>task.completedDates?.length))throw fail('Completed historical batches retain their original representation.',409);
    if(tasks.some(task=>!uuid(task.batch_task_id)))throw fail('Review unresolved historical task identities first.',409);
    const [forecasts,allocations,observations,reviews]=await Promise.all([
      allSql('SELECT id,revision,profile_version_id,snapshot_json FROM production_forecast_snapshots WHERE batch_id=? ORDER BY revision DESC',[id]),
      capacity.allocationRows(),allSql('SELECT * FROM production_checklist_observations WHERE batch_id=? ORDER BY id',[id]),
      allSql('SELECT * FROM production_work_reviews WHERE batch_id=? ORDER BY recorded_at',[id])]);
    const existingAllocations=allocations.filter(row=>row.batch_id===id);
    const finalReview=reviews.filter(row=>row.requirement_id==='batch').at(-1);
    if(finalReview&&['completed','closed','cancelled'].includes(JSON.parse(finalReview.payload).status))throw fail('Closed historical batches retain their original representation.',409);
    const decisions=body.decisions||{},valid=new Set(version?version.requirements.filter(req=>req.disposition==='included').map(req=>req.processKey):PROCESSES.map(req=>req.key));
    if(typeof decisions!=='object'||Array.isArray(decisions)||Object.keys(decisions).some(key=>!valid.has(key)))throw fail('Review applicable standardized processes.');
    const conflicts=[];
    if(existingAllocations.length)conflicts.push('Existing forecast allocations require explicit reconciliation before transition.');
    const rows=PROCESSES.map(def=>{
      const applicable=valid.has(def.key),decision=decisions[def.key]||{};
      if(decision.completed!==undefined&&typeof decision.completed!=='boolean')throw fail('Choose a valid completion decision.');
      const done=applicable&&decision.completed===true;
      const evidence=text(decision.evidence,1000);
      if(done&&!evidence)conflicts.push(def.name+' · Explain the completed work being confirmed.');
      const planned=entry.batch.processPlan?.provisional?tasks.find(task=>task.processKey===def.key)?.plannedLaborAllocations:null;
      if(planned?.length&&(!applicable||decision.date&&decision.date!==planned[0].date))conflicts.push(def.name+' · Return or reschedule its existing dated labor in Schedule Batch Labor before changing applicability or dates.');
      const scheduledDate=applicable&&(planned?.length?planned[0].date:decision.date?date(decision.date,false):null);
      return {...def,applicable,status:!applicable?'not_applicable':done?'completed':'open',scheduledDate,
        evidence,scheduledHours:applicable&&Array.isArray(planned)?require('./planned-process-labor').total(planned)/3600:0,assignments:[],...(applicable&&Array.isArray(planned)?{plannedLaborAllocations:planned}:{})};
    });
    const token=hash([id,row.tasks,version?.id??null,rows,forecasts,existingAllocations,observations,reviews]);
    return {id,date:row.schedule_date,versionId:version?.id??null,itemId:product?.id??null,token,checklist:entry.batch.checklist||{},
      originalPlan:entry.batch.processPlan||null,originalBatch:entry.batch,tasks,rows,conflicts,
      forecasts:forecasts.map(saved=>({id:saved.id,revision:saved.revision,estimate:JSON.parse(saved.snapshot_json).estimate})),existingAllocations,observations,reviews};
  }
  async function apply(id,body){
    const reason=text(body.reason,1000),reviewer=text(body.reviewer,120);
    if(!uuid(body.requestId)||!reason||!reviewer||body.confirmed!==true)throw fail('Confirm the individual transition, reviewer and reason.');
    const current=await locate(id),prior=current.entry.batch.processPlan?.transition;
    if(prior?.requestId===body.requestId){if(prior.requestHash!==hash(body))throw fail('Request ID already used.',409);return current.entry.batch.processPlan;}
    const value=await preview(id,body);
    if(body.token!==value.token||value.conflicts.length)throw fail('Resolve transition conflicts and confirm a current preview.',409);
    const version=value.versionId?await profiles.find(value.versionId):null,plan=version?makePlan(version):provisionalPlan(value.itemId);
    plan.transition={...(value.originalPlan?.transition?.bulk?{bulk:true,legacyCutoff:value.originalPlan.transition.legacyCutoff||value.originalPlan.transition.recordedAt}:{}),requestId:body.requestId,requestHash:hash(body),reviewer,actor:'administrator',reason,recordedAt:clock().toISOString(),
      originalChecklist:value.checklist,originalBatch:value.originalBatch,originalPlan:value.originalPlan,originalTasks:value.tasks,reviewedCompleted:value.rows.filter(row=>row.status==='completed').map(row=>row.key),decisions:value.rows,forecastIds:value.forecasts.map(row=>row.id),observationIds:value.observations.map(row=>row.id),reviewIds:value.reviews.map(row=>row.id)};
    const source=await locate(id);
    if(source.row.tasks!==current.row.tasks)throw fail('The calendar changed. Review again.',409);
    await calendarStore.save(value.date,revision(source.row),previous=>{
      const payload=parse(previous.tasks),entry=batches(payload).find(row=>row.batch.batch_id===id);
      const scheduled=value.rows.filter(row=>row.applicable).map(row=>{const task={processKey:row.key,scheduleDate:row.scheduledDate||'',totalHours:0,assignments:[],generatedTaskPlanned:false};return Array.isArray(row.plannedLaborAllocations)?require('./planned-process-labor').apply(task,row.plannedLaborAllocations):task;});
      attach(payload,entry,plan,scheduled);
      for(const row of value.rows)if(row.status==='completed')entry.batch.checklist[row.key]=true;
      return JSON.stringify(payload);
    },{transition:{...plan.transition,batchId:id,profileVersionId:plan.profileVersionId,processes:plan.processes}});
    return plan;
  }
  async function candidates(){
    const result=[];
    for(const row of await calendarRows()){
      const payload=parse(row.tasks),owners=batches(payload);
      for(const entry of owners){
        if(legacyArchive.archiveInfo(payload,entry,row.schedule_date).allArchived||entry.batch.processPlan&&!entry.batch.processPlan.provisional)continue;
        const tasks=generatedTasks(payload).filter(({task})=>resolveParent(task,owners)?.key===entry.key).map(({task})=>task);
        const checked=PROCESSES.filter(process=>entry.batch.checklist?.[process.key]).length;
        if(checked===PROCESSES.length&&tasks.every(task=>task.completedDates?.length))continue;
        result.push({id:entry.batch.batch_id||null,date:row.schedule_date,product:entry.name,brand:entry.type,number:entry.index+1,
          quantity:entry.batch.units,provisional:Boolean(entry.batch.processPlan?.provisional),completedLegacyTasks:tasks.filter(task=>task.completedDates?.length).length,
          legacyTasks:tasks.length,checked});
      }
    }
    return result.sort((a,b)=>b.date.localeCompare(a.date)||a.product.localeCompare(b.product));
  }
  function register(app){
    app.get('/admin/production-process-transition/candidates',async(req,res)=>{
      if(!requireAdmin(req,res))return;
      try{res.json(await candidates());}catch{res.status(500).json({message:'Transition review queue is unavailable.'});}
    });
    app.get('/admin/production-process-transition/:id/history',async(req,res)=>{if(!requireAdmin(req,res))return;try{res.json(await history(req.params.id));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Transition history unavailable.'});}});
    for(const [action,handler] of [['preview',preview],['apply',apply]])app.post('/admin/production-process-transition/:id/'+action,async(req,res)=>{
      if(!requireAdmin(req,res))return;
      try{res.json(await handler(req.params.id,req.body||{}));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Process transition unavailable.'});}
    });
  }
  return {initialize,commit,history,preview,apply,register};
};
