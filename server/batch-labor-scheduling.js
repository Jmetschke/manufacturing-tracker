const {createHash}=require('node:crypto');
const {uuid,findBatch,generatedTasks}=require('./production-identity');
const {revision}=require('./calendar-store');
const {date,fail}=require('./production-requirement-config');
const {daysBetween,addDay}=require('./production-availability');
const planned=require('./planned-process-labor');
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const terminal=new Set(['completed','not_applicable','closed','cancelled']);
const total=rows=>rows.reduce((sum,row)=>sum+row.seconds,0);
function create({calendarStore,parse,capacity,outstanding,requireAdmin,pendingGuard,clock=()=>new Date(),maxPayload=100000}){
  async function state(id){
    if(!uuid(id))throw fail('Choose a permanent production batch.');
    await pendingGuard(id);const detail=await outstanding.details(id,{skipPreview:true}),batch=detail.batch;
    if(!batch.processPlan||batch.historical||batch.missingCalendar||batch.duplicate)throw fail('Choose a current standardized production batch.',409);
    const row=await calendarStore.read(batch.cookDate);if(!row)throw fail('The original calendar day is unavailable.',409);
    const payload=parse(row.tasks),owner=findBatch(payload,{batch_id:id}),tasks=generatedTasks(payload).filter(({task})=>task.batch_id===id);
    const rows=batch.requirements.filter(req=>req.processKey).map(req=>{
      const matches=tasks.filter(({task})=>task.requirementId===req.id&&task.processKey===req.processKey);if(matches.length!==1)throw fail('A standardized process has an unresolved calendar identity.',409);
      const task=matches[0].task,state=detail.progress.requirements.find(line=>line.id===req.id),remaining=state?.remaining?.seconds;
      const estimated=req.forecast==null?null:req.forecast*3600,complete=terminal.has(req.status)||owner.batch.checklist?.[req.processKey]===true,seconds=complete?0:Number.isFinite(remaining)&&remaining>=0?remaining:null;
      const fixed=req.allocations.length>0||task.assignments?.length>0||(!planned.isExplicit(task)&&Number(task.days||1)>1);
      const stored=planned.isExplicit(task)?planned.normalize(task.plannedLaborAllocations):null;
      let allocations;if(req.allocations.length){const dated=new Map();for(const allocation of req.allocations)dated.set(allocation.work_date,(dated.get(allocation.work_date)||0)+allocation.minutes*60);allocations=[...dated].map(([date,seconds])=>({date,seconds}));}
      else if(stored)allocations=stored;else {const days=require('./legacy-task-archive').allDays(task,batch.cookDate);allocations=days.flatMap(day=>{const value=day.hours!=null?day.hours*3600:days.length===1?seconds:null;return Number.isFinite(value)&&value>0?[{date:day.date,seconds:value}]:[];});}
      const booked=total(allocations),locked=complete||fixed||seconds==null||seconds<=planned.EPSILON;
      const canMoveUnknown=!complete&&!fixed&&seconds==null;
      const unknownDates=canMoveUnknown?(stored?stored.map(row=>row.date):task.scheduleDate?[task.scheduleDate]:[]):[];
      return {id:req.id,taskId:task.batch_task_id,key:req.processKey,name:req.name,status:req.status,estimatedSeconds:estimated,remainingSeconds:seconds,allocations,bookedSeconds:booked,explicit:stored!==null,locked,canMoveUnknown,unknownDates,reason:complete?'Completed work is locked':fixed?'Existing employee or reviewed forecast allocations use their original editor':seconds==null?'Missing remaining labor estimate':seconds<=planned.EPSILON?'Full labor recorded; no remaining work':null,overallocated:seconds!=null&&booked>seconds+planned.EPSILON,dependencies:req.review?.dependencies||[],rate:req.rateProvenance||null,rateSource:req.rateProvenance?.label||null};
    });
    const token=hash([id,revision(row),batch.quantity,batch.profileVersionId,rows.map(line=>[line.id,line.taskId,line.status,line.remainingSeconds,line.estimatedSeconds,line.locked,line.allocations,line.canMoveUnknown,line.unknownDates]),detail.progress.schedule?.pending]);
    if(detail.progress.schedule?.pending)throw fail('Resolve the pending batch reschedule before editing labor dates.',409);
    return {id,product:batch.name,itemId:batch.itemId,number:batch.number,quantity:batch.quantity,unit:batch.basis,cookDate:batch.cookDate,revision:revision(row),token,rows,request:owner.batch.laborScheduleRequest||null};
  }
  async function read(id,from){const model=await state(id),start=date(from||model.cookDate,false),end=addDay(start,4),dashboard=await capacity.dashboard(start,end),editable=new Set(model.rows.filter(row=>!row.locked).map(row=>row.id));return {...model,days:dashboard.days.map(day=>({date:day.date,available:day.available,assigned:day.scheduled,production:day.scheduledProduction,facility:day.scheduledFacility,complete:day.availabilityComplete,shortage:day.capacity.shortage,editableBooked:day.legacy.filter(row=>row.batchId===id&&editable.has(row.requirementId)).reduce((sum,row)=>sum+row.hours,0),warnings:day.warnings}))};}
  async function save(id,body){
    if(!uuid(body.requestId)||typeof body.token!=='string'||!Array.isArray(body.processes)||!body.processes.length||body.processes.length>6)throw fail('Choose the reviewed batch labor schedule.');
    const digest=hash([id,body]),model=await state(id);if(model.request?.id===body.requestId){if(model.request.digest!==digest)throw fail('Scheduling request ID already used.',409);return {saved:true,revision:model.revision,requestId:body.requestId};}
    if(model.token!==body.token)throw fail('Labor estimates, completion or schedule changed. Reload and review the current plan.',409);
    const edits=new Map();
    for(const edit of body.processes){
      const line=model.rows.find(row=>row.id===edit?.id);
      if(!line||edits.has(line.id))throw fail('Choose distinct editable processes.');
      if(edit.moveUnknown){
        if(!line.canMoveUnknown)throw fail(line.reason||'This process no longer has an unknown estimate.',409);
        const source=edit.moveUnknown.from===null?null:date(edit.moveUnknown.from,false),target=edit.moveUnknown.to===null?null:date(edit.moveUnknown.to,false);
        if(source===target||source&&!line.unknownDates.includes(source)||!source&&line.unknownDates.length)throw fail('The unknown labor date changed. Refresh the board.',409);
        // A missing estimate can have a genuine date without representing zero labor.
        // Retain any previously booked numeric portions if an estimate became unavailable.
        if(line.allocations.length){const entries=target?planned.move(line.allocations,source,target):line.allocations.filter(row=>row.date!==source);edits.set(line.id,{entries});}
        else edits.set(line.id,{unknownDate:target});
        continue;
      }
      if(line.locked)throw fail(line.reason||'Choose an editable process.');
      const entries=planned.normalize(edit.allocations);
      if(total(entries)>line.remainingSeconds+planned.EPSILON&&total(entries)>line.bookedSeconds+planned.EPSILON)throw fail(line.name+' exceeds its remaining labor estimate. Revise the estimate or reduce the allocation.');
      edits.set(line.id,{entries});
    }
    const saved=await calendarStore.save(model.cookDate,model.revision,prior=>{const payload=parse(prior.tasks),owner=findBatch(payload,{batch_id:id}),tasks=generatedTasks(payload).filter(({task})=>task.batch_id===id);for(const [requirement,edit] of edits){const line=model.rows.find(row=>row.id===requirement),matching=tasks.filter(({task})=>task.batch_task_id===line.taskId&&task.requirementId===requirement);if(matching.length!==1||owner.batch.checklist?.[line.key])throw fail('The process identity or completion changed. Reload the batch.',409);const task=matching[0].task;if(Object.hasOwn(edit,'unknownDate')){if(edit.unknownDate){delete task.plannedLaborAllocations;task.scheduleDate=edit.unknownDate;task.workDates=[edit.unknownDate];task.days=1;task.totalHours=0;task.generatedTaskPlanned=true;}else planned.apply(task,[]);}else planned.apply(task,edit.entries);}owner.batch.laborScheduleRequest={id:body.requestId,digest,recordedAt:clock().toISOString(),actor:'administrator'};const text=JSON.stringify(payload);if(text.length>maxPayload)throw fail('The calendar day is too large to save.');return text;});return {saved:true,revision:saved.revision,requestId:body.requestId,checklistEvidencePending:saved.checklistEvidencePending||false};
  }
  async function board(from,to){daysBetween(from,to,42);const dashboard=await capacity.dashboard(from,to),workload=await outstanding.workload({from,to},dashboard);return {from,to,days:dashboard.days.map(day=>({date:day.date,gross:day.gross,vault:day.vault,otherUnavailable:day.otherUnavailable,available:day.available,scheduled:day.scheduled,production:day.scheduledProduction,facility:day.scheduledFacility,complete:day.availabilityComplete,unknown:workload.days.find(row=>row.date===day.date)?.unknown||0,capacity:day.capacity,warnings:day.warnings})),workload};}
  function register(app){const route=(method,path,handler)=>app[method]('/admin/batch-labor-scheduling'+path,async(req,res)=>{if(!requireAdmin(req,res))return;res.set('Cache-Control','no-store');try{res.json(await handler(req));}catch(error){if(!error.status)console.error('Batch labor scheduling:',error.message);res.status(error.status||500).json({message:error.status?error.message:'Batch labor scheduling is temporarily unavailable.'});}});route('get','/board',req=>board(req.query.from,req.query.to));route('get','/:id',req=>read(req.params.id,req.query.from));route('post','/:id',req=>save(req.params.id,req.body||{}));}
  return {state,read,save,board,register};
}
module.exports={create};
