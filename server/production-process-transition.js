const {randomUUID}=require('node:crypto');
const {uuid,batches,generatedTasks,resolveParent}=require('./production-identity');
const {revision}=require('./calendar-store');
const {makePlan,attach,hash,PROCESSES}=require('./standard-processes');
const {fail,text}=require('./production-requirement-config');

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
    if(entry.batch.processPlan)throw fail('This batch already has a standardized process plan.',409);
    const active=await profiles.standardizedProfiles();
    const version=active.find(profile=>profile.id===body.versionId);
    if(!version)throw fail('Choose an effective published standardized profile for this batch.');
    const product=await allSql('SELECT id,name FROM items WHERE id=?',[version.item_id]);
    if(product.length!==1||!profiles.matchesProduct(entry.name,product[0].name))throw fail('The selected profile belongs to another product.');
    if(PROCESSES.every(process=>entry.batch.checklist?.[process.key]))throw fail('Completed historical batches retain their original representation.',409);
    const tasks=generatedTasks(payload).filter(({task})=>resolveParent(task,batches(payload))?.batch.batch_id===id).map(({task})=>task);
    if(tasks.some(task=>!uuid(task.batch_task_id)))throw fail('Review unresolved historical task identities first.',409);
    const [forecasts,allocations,observations,reviews]=await Promise.all([
      allSql('SELECT id,revision,profile_version_id,snapshot_json FROM production_forecast_snapshots WHERE batch_id=? ORDER BY revision DESC',[id]),
      capacity.allocationRows(),allSql('SELECT * FROM production_checklist_observations WHERE batch_id=? ORDER BY id',[id]),
      allSql('SELECT * FROM production_work_reviews WHERE batch_id=? ORDER BY recorded_at',[id])]);
    const existingAllocations=allocations.filter(row=>row.batch_id===id);
    const finalReview=reviews.filter(row=>row.requirement_id==='batch').at(-1);
    if(finalReview&&['completed','closed','cancelled'].includes(JSON.parse(finalReview.payload).status))throw fail('Closed historical batches retain their original representation.',409);
    const mappings=body.mappings||{},valid=new Set(version.requirements.filter(req=>req.disposition==='included').map(req=>req.processKey));
    if(Object.keys(mappings).some(key=>!tasks.some(task=>task.batch_task_id===key))||Object.values(mappings).some(value=>value!=='excluded'&&!valid.has(value)))throw fail('Choose applicable processes or explicitly exclude historical tasks.');
    const conflicts=[];
    if(existingAllocations.length)conflicts.push('Existing forecast allocations require explicit reconciliation before transition.');
    if(tasks.some(task=>!mappings[task.batch_task_id]))conflicts.push('Review each historical task before transitioning.');
    const completeTask=task=>new Set(task.completedDates||[]).size>=Math.max(1,Number(task.days)||1);
    const rows=PROCESSES.map(def=>{
      const applicable=valid.has(def.key),mapped=tasks.filter(task=>mappings[task.batch_task_id]===def.key);
      const checklistComplete=Boolean(entry.batch.checklist?.[def.key]);
      const done=applicable&&checklistComplete&&mapped.every(completeTask);
      const scheduled=mapped.filter(task=>Number(task.totalHours)>0||task.assignments?.length);
      const dates=[...new Set(scheduled.map(task=>task.scheduleDate||row.schedule_date))];
      if(scheduled.some(task=>Number(task.days)>1)||dates.length>1)conflicts.push(def.name+' has multi-date scheduled work. Reconcile its dates before transition.');
      const evidenceWarning=applicable&&checklistComplete&&!done?'Existing checklist is complete but contributing historical tasks remain incomplete.':null;
      if(evidenceWarning)conflicts.push(def.name+' · '+evidenceWarning);
      return {...def,applicable,status:!applicable?'not_applicable':done?'completed':'open',mapped:mapped.map(task=>task.batch_task_id),
        scheduledDate:dates.length===1?dates[0]:null,scheduledHours:scheduled.reduce((sum,task)=>sum+(Number(task.totalHours)||0),0),
        assignments:scheduled.flatMap(task=>task.assignments||[]),evidenceWarning};
    });
    const token=hash([id,row.tasks,version.id,mappings,forecasts,existingAllocations,observations,reviews]);
    return {id,date:row.schedule_date,versionId:version.id,token,checklist:entry.batch.checklist||{},tasks,rows,conflicts,forecasts:forecasts.map(saved=>({id:saved.id,revision:saved.revision,estimate:JSON.parse(saved.snapshot_json).estimate})),existingAllocations,observations,reviews};
  }
  async function apply(id,body){
    const reason=text(body.reason,1000),reviewer=text(body.reviewer,120);
    if(!uuid(body.requestId)||!reason||!reviewer||body.confirmed!==true)throw fail('Confirm the individual transition, reviewer and reason.');
    const current=await locate(id),prior=current.entry.batch.processPlan?.transition;
    if(prior?.requestId===body.requestId){if(prior.requestHash!==hash(body))throw fail('Request ID already used.',409);return current.entry.batch.processPlan;}
    const value=await preview(id,body);
    if(body.token!==value.token||value.conflicts.length)throw fail('Resolve transition conflicts and confirm a current preview.',409);
    const version=await profiles.find(value.versionId),plan=makePlan(version);
    plan.transition={requestId:body.requestId,requestHash:hash(body),reviewer,actor:'administrator',reason,recordedAt:clock().toISOString(),
      originalChecklist:value.checklist,originalTasks:value.tasks,mappings:body.mappings||{},forecastIds:value.forecasts.map(row=>row.id),observationIds:value.observations.map(row=>row.id),reviewIds:value.reviews.map(row=>row.id)};
    const source=await locate(id);
    if(source.row.tasks!==current.row.tasks)throw fail('The calendar changed. Review again.',409);
    await calendarStore.save(value.date,revision(source.row),previous=>{
      const payload=parse(previous.tasks),entry=batches(payload).find(row=>row.batch.batch_id===id);
      const scheduled=value.rows.filter(row=>row.applicable).map(row=>({processKey:row.key,scheduleDate:row.scheduledDate||'',totalHours:row.scheduledHours,
        assignments:row.assignments,generatedTaskPlanned:row.scheduledHours>0||row.assignments.length>0,hoursOverridden:row.scheduledHours>0}));
      attach(payload,entry,plan,scheduled);
      for(const row of value.rows)if(row.status==='completed')entry.batch.checklist[row.key]=true;
      return JSON.stringify(payload);
    },{transition:{...plan.transition,batchId:id,profileVersionId:plan.profileVersionId,processes:plan.processes}});
    return plan;
  }
  function register(app){
    app.get('/admin/production-process-transition/:id/history',async(req,res)=>{if(!requireAdmin(req,res))return;try{res.json(await history(req.params.id));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Transition history unavailable.'});}});
    for(const [action,handler] of [['preview',preview],['apply',apply]])app.post('/admin/production-process-transition/:id/'+action,async(req,res)=>{
      if(!requireAdmin(req,res))return;
      try{res.json(await handler(req.params.id,req.body||{}));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Process transition unavailable.'});}
    });
  }
  return {initialize,commit,history,preview,apply,register};
};
