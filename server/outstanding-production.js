const legacyArchive=require('./legacy-task-archive');
const workState=require('./production-work-state');
const { randomUUID, createHash } = require('node:crypto');
const { uuid,batches,generatedTasks,resolveParent } = require('./production-identity');
const { date,fail,text,basis } = require('./production-requirement-config');
const { centralDay,centralMidnight,nextDay } = require('./production-labor');
const { KEYS } = require('./batch-checklist');
const { calculateManufacturingProgress,measurementScope } = require('./manufacturing-progress');
const { aggregatePerformance,aggregateRequirementPerformance,performanceTotals } = require('./production-performance');
const standardProcesses=require('./standard-processes');
const { batchInput } = require('./production-forecast-snapshots');

const states=['not_started','ready','scheduled','in_progress','partial','completed','blocked','not_applicable','cancelled','closed','unresolved'];
const terminal=new Set(['completed','not_applicable','cancelled','closed']);
const digest=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const batchKey='batch';
const scopeKey=(batch,requirement)=>batch+':'+requirement;

function measures(line, allocations, today) {
  const allocated=allocations.reduce((sum,row)=>sum+row.minutes/60,0);
  const forecast=line?.laborSeconds==null?null:line.laborSeconds/3600;
  return {forecast, allocated, unallocated:forecast==null?null:Math.max(0,forecast-allocated),
    excess:forecast==null?null:Math.max(0,allocated-forecast),
    future:allocations.filter(row=>row.work_date>=today).reduce((sum,row)=>sum+row.minutes/60,0),
    past:allocations.filter(row=>row.work_date<today).reduce((sum,row)=>sum+row.minutes/60,0)};
}

module.exports=function createOutstanding({allSql,getSql,runSql,withTransaction,calendarRows,parseCalendar,capacity,snapshots,
  evidence,labor,requirements:profiles,requireAdmin,readinessPolicy=async()=>({cutoff:"2026-12-15"}),rescheduleGuard=async()=>{},scheduleHistory=async()=>new Map(),setChecklist,readChecklistRevision,confirmations,saveConfirmation,location,clock=()=>new Date()}) {
  const facilityDay=()=>new Intl.DateTimeFormat('en-CA',{timeZone:location==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock());
  const laborAllocation=require('./production-labor-allocation').create({allSql,runSql,withTransaction,labor,evidence,clock});
  async function initialize() {
    await runSql(`CREATE TABLE IF NOT EXISTS production_work_reviews (
      id TEXT PRIMARY KEY,batch_id TEXT NOT NULL,requirement_id TEXT NOT NULL,
      revision INTEGER NOT NULL,request_id TEXT NOT NULL UNIQUE,digest TEXT NOT NULL,
      recorded_at TEXT NOT NULL,payload TEXT NOT NULL,UNIQUE(batch_id,requirement_id,revision))`);
    await runSql('CREATE INDEX IF NOT EXISTS production_work_batch ON production_work_reviews(batch_id,requirement_id,revision)');
    for(const action of ['UPDATE','DELETE']) await runSql(`CREATE TRIGGER IF NOT EXISTS production_work_no_${action.toLowerCase()}
      BEFORE ${action} ON production_work_reviews BEGIN SELECT RAISE(ABORT,'Production work history is immutable'); END`);
    await runSql(`CREATE TABLE IF NOT EXISTS production_checklist_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,batch_id TEXT NOT NULL,step TEXT NOT NULL,
      checked INTEGER NOT NULL,calendar_revision TEXT NOT NULL,recorded_at TEXT NOT NULL)`);
    const columns=await allSql('PRAGMA table_info(production_checklist_observations)');
    if(!columns.some(column=>column.name==='employee_id')) {
      try {await runSql('ALTER TABLE production_checklist_observations ADD COLUMN employee_id INTEGER');}
      catch(error) {if(!/duplicate column/i.test(error.message))throw error;}
    }
    await runSql('CREATE INDEX IF NOT EXISTS production_checklist_history ON production_checklist_observations(batch_id,step,id)');
  }
  async function observeChecklist(previous,saved,actor,transaction) {
    const before=new Map(batches(parseCalendar(previous?.tasks) || {}).map(entry=>[entry.batch.batch_id,entry.batch.checklist || {}]));
    const changed=[];
    for(const entry of batches(parseCalendar(saved.tasks))) {
      const id=entry.batch.batch_id;
      if(!uuid(id)) continue;
      for(const step of KEYS) {
        if(entry.batch.processPlan&&!entry.batch.processPlan.processes.some(process=>process.key===step&&process.applicable))continue;
        const checked=Boolean(entry.batch.checklist?.[step]);
        if(checked!==Boolean(before.get(id)?.[step])) changed.push([id,step,Number(checked),saved.revision]);
      }
    }
    if(!changed.length) return;
    const now=clock().toISOString();
    const record=async tx=>{
      for(const row of changed) await runSql(`INSERT INTO production_checklist_observations
        (batch_id,step,checked,calendar_revision,recorded_at,employee_id) VALUES (?,?,?,?,?,?)`,[...row,now,actor?.batchId===row[0]&&actor?.step===row[1]?actor.employeeId:null],tx);
    };
    if(transaction)await record(transaction);else await withTransaction(record);
  }
  async function checklistEvidence(batchId,tx) {
    const rows=await allSql(`SELECT * FROM production_checklist_observations a WHERE ${batchId?'a.batch_id=? AND ':''}
      a.id=(SELECT b.id FROM production_checklist_observations b WHERE b.batch_id=a.batch_id AND b.step=a.step ORDER BY b.recorded_at DESC,b.id DESC LIMIT 1)`,batchId?[batchId]:[],tx);
    return new Map(rows.map(row=>[scopeKey(row.batch_id,row.step),row]));
  }
  function completion(audited,checklist,observations,id) {
    if(!audited) return null;
    if(terminal.has(audited.status)) return {status:audited.status,source:audited.progressSource==='employee_report'?'employee report':'manual review',
      completedAt:audited.status==='completed'?audited.completedAt || audited.recordedAt:null,employeeId:audited.employeeId??null};
    if(!audited.checklistKey || !checklist?.[audited.checklistKey]) return null;
    const observed=observations.get(scopeKey(id,audited.checklistKey));
    return {status:'completed',source:'reviewed checklist link',completedAt:observed?.checked?observed.recorded_at:null,employeeId:observed?.checked?observed.employee_id??null:null};
  }
  function review(row) {return row?{...JSON.parse(row.payload),revision:row.revision,recordedAt:row.recorded_at}:null;}
  async function reviews(batchId,tx) {
    return allSql(`SELECT a.* FROM production_work_reviews a WHERE ${batchId?'a.batch_id=? AND ':''}
      a.revision=(SELECT MAX(b.revision) FROM production_work_reviews b WHERE b.batch_id=a.batch_id AND b.requirement_id=a.requirement_id)`,
      batchId?[batchId]:[],tx);
  }

  async function catalog(tx) {
    const [calendar,events,allocations,retained,observations,receipts]=await Promise.all([
      calendarRows(),reviews(undefined,tx),capacity.allocationRows(tx),
      allSql(`SELECT s.batch_id,s.item_id,s.id,s.snapshot_json${confirmations?',s.profile_version_id,v.requirements_json':''}
        FROM production_forecast_snapshots s ${confirmations?'LEFT JOIN production_profile_versions v ON v.id=s.profile_version_id':''}
        WHERE s.revision=(SELECT MAX(revision) FROM production_forecast_snapshots r WHERE r.batch_id=s.batch_id)`,[],tx),
      checklistEvidence(undefined,tx),confirmations?.history() || []
    ]);
    const saved=retained.map(row=>({...row,...JSON.parse(row.snapshot_json)}));
    const savedByBatch=new Map(saved.map(row=>[row.batch_id,row]));
    const receiptByTask=new Map(),legacyReceiptBatches=new Set(),laborEntriesByBatch=new Map();
    for(const receipt of receipts){
      if(receipt.legacy)legacyReceiptBatches.add(receipt.batchId);
      for(const task of receipt.tasks)if(!task.identityOnly)receiptByTask.set(scopeKey(receipt.batchId,task.id),{receipt,task});
      for(const entry of receipt.laborEntries||[]){
        if(!laborEntriesByBatch.has(receipt.batchId))laborEntriesByBatch.set(receipt.batchId,new Map());
        laborEntriesByBatch.get(receipt.batchId).set(entry.id,entry);
      }
    }
    const forecasts=await capacity.demandCatalog(saved);
    const dateNow=facilityDay();
    const byId=new Map(forecasts.map(row=>[row.id,row]));
    const reviewMap=new Map(events.map(row=>[scopeKey(row.batch_id,row.requirement_id),review(row)]));
    const byBatch=new Map();
    for(const row of allocations) {
      if(!byBatch.has(row.batch_id)) byBatch.set(row.batch_id,[]);
      byBatch.get(row.batch_id).push(row);
    }
    const items=new Map(), duplicates=new Set(),profileBases=new Map();
    const authoritative=calendar.flatMap(row=>batches(parseCalendar(row.tasks)).map(entry=>({row,entry})));
    const ownerIds=new Set(authoritative.map(({entry})=>entry.batch.batch_id));
    for(const record of saved) if(!ownerIds.has(record.batch_id)) {
      byId.set(record.batch_id,{ itemId:record.item_id,snapshotId:record.id,estimate:record.estimate,stale:true });
      authoritative.push({row:{schedule_date:record.batch.date},entry:{name:record.batch.label,type:'',
        batch:{batch_id:record.batch_id,units:record.batch.quantity}},retained:true});
      ownerIds.add(record.batch_id);
    }
    for(const row of events) if(!ownerIds.has(row.batch_id)) {
      const meta=review(row).batchMetadata;
      if(!meta) continue;
      authoritative.push({row:{schedule_date:meta.cookDate},entry:{name:meta.name,type:meta.brand,
        batch:{batch_id:row.batch_id,units:meta.quantity}},retained:true});
      ownerIds.add(row.batch_id);
    }
    for(const {row,entry,retained:missingCalendar} of authoritative) {
      const permanent=uuid(entry.batch.batch_id);
      const id=permanent?entry.batch.batch_id:`legacy:${row.schedule_date}:${entry.type}:${entry.index}`;
      if(items.has(id)) {duplicates.add(id);continue;}
      const plan=entry.batch.processPlan;
      const payload=!missingCalendar?parseCalendar(row.tasks):null;
      const owners=payload?batches(payload):[];
      const linkedTasks=payload?generatedTasks(payload).filter(({task})=>resolveParent(task,owners)?.key===entry.key):[];
      const archive=payload?legacyArchive.archiveInfo(payload,entry,row.schedule_date):{allArchived:false,archivedTasks:[],assignmentCount:0};
      const legacyHistory=entry.batch.legacyProductionHistory;
      if(legacyHistory?.historical)archive.allArchived=true;
      if(plan&&!profileBases.has(plan.profileVersionId)){
        const profile=await profiles?.find?.(plan.profileVersionId,tx).catch(()=>null);
        profileBases.set(plan.profileVersionId,profile?.config?.batchBasis?.confirmed?profile.config.batchBasis.unit:null);
      }
      const saved=savedByBatch.get(id),compatibleSnapshot=!plan||saved?.profile_version_id===plan.profileVersionId;
      const candidateForecast=byId.get(id);
      const forecast=!archive.allArchived&&(compatibleSnapshot||candidateForecast?.planningEstimate)?candidateForecast:null, originalReview=reviewMap.get(scopeKey(id,batchKey));
      const record=plan?.transition?.bulk&&originalReview?.recordedAt<plan.transition.recordedAt?undefined:originalReview;
      const snapshot=compatibleSnapshot?saved:null;
      const definitions=new Map((snapshot?.requirements_json?JSON.parse(snapshot.requirements_json):[]).map(req=>[req.id,req]));
      const active=(byBatch.get(id)||[]).filter(allocation=>(!plan?.transition?.bulk||standardProcesses.applicable(plan).some(process=>process.id===allocation.requirement_id)&&!allocation.legacy_task_id)&&!archive.allArchived&&!archive.archivedTasks.some(({task})=>task.batch_task_id===allocation.legacy_task_id&&task.legacyArchivedDays.some(day=>day.date===allocation.work_date)));
      const lines=new Map((forecast?.estimate?.rows||[]).map(line=>[line.id,forecast?.legacyTimingRetired?{...line,laborSeconds:null,rateProvenance:null}:line]));
      const planningEstimate=forecast?.planningEstimate;
      if(planningEstimate)for(const line of planningEstimate.rows)if(line.laborSeconds!=null||line.adaptiveMissing||!lines.has(line.id)||forecast?.legacyTimingRetired)lines.set(line.id,line);
      if(plan?.transition?.bulk)for(const id of lines.keys())if(!standardProcesses.applicable(plan).some(process=>process.id===id))lines.delete(id);
      const forecastLineIds=new Set(lines.keys());
      if(plan)for(const process of standardProcesses.applicable(plan))if(!lines.has(process.id))lines.set(process.id,{id:process.id,name:process.name,phase:process.phase,processKey:process.key,processScope:standardProcesses.processScope(plan.profileVersionId,process,entry.batch.units)});
      for(const row of active) if(!lines.has(row.requirement_id)) lines.set(row.requirement_id,{id:row.requirement_id,name:'Earlier forecast requirement',phase:'Unclassified'});
      for(const row of events) if(!plan&&row.batch_id===id && row.requirement_id!==batchKey && !lines.has(row.requirement_id)) {
        const prior=review(row);
        lines.set(row.requirement_id,{id:row.requirement_id,name:prior.name || 'Reviewed requirement',phase:prior.phase || 'Unclassified'});
      }
      const requirements=(archive.allArchived?[]:[...lines.values()]).map(line=>{
        const rawReview=reviewMap.get(scopeKey(id,line.id));
        const storedReview=plan?.transition?.bulk&&rawReview?.recordedAt<plan.transition.recordedAt?undefined:rawReview;
        const process=plan?.processes.find(row=>row.id===line.id&&row.applicable);
        const audited=process?{...storedReview,checklistKey:process.key,dependencies:process.dependencies,measurementScope:storedReview?.measurementScope||line.processScope||standardProcesses.processScope(plan.profileVersionId,process,entry.batch.units)}:storedReview;
        const rawReceipt=receiptByTask.get(scopeKey(id,line.id));
        const prior=plan?.transition?.bulk&&rawReceipt?.receipt.recordedAt<plan.transition.recordedAt?undefined:rawReceipt;
        const scope=process?standardProcesses.processScope(plan.profileVersionId,process,entry.batch.units):forecastLineIds.has(line.id)?measurementScope(line):null;
        const receiptApplies=prior && scope===prior.task.scope &&
          (!storedReview || storedReview.recordedAt<=prior.receipt.recordedAt) &&
          (!prior.task.checklistKey || Boolean(entry.batch.checklist?.[prior.task.checklistKey])===(prior.task.completed!==false));
        const transitionCompleted=process&&plan.transition?.reviewedCompleted?.includes(process.key)&&entry.batch.checklist?.[process.key]===true;
        const confirmed=receiptApplies?{status:prior.task.completed===false?'ready':'completed',
          source:prior.task.checklistKey?'reviewed checklist link':'sequence confirmation',
          completedAt:prior.task.completed===false?null:prior.receipt.recordedAt,employeeId:prior.receipt.employeeId,reviewer:prior.receipt.reviewer||null,
          confirmation:prior.task.direct?'direct':'preceding'}:transitionCompleted?{status:'completed',source:'reviewed transition',completedAt:null,employeeId:null}:completion(audited,entry.batch.checklist,observations,id);
        const assigned=active.filter(row=>row.requirement_id===line.id);
        const planningTask=process&&linkedTasks.find(({task})=>task.requirementId===line.id&&Array.isArray(task.plannedLaborAllocations))?.task;
        const plannedAllocations=!assigned.length&&planningTask?planningTask.plannedLaborAllocations:[];
        const measurement=measures(line,[...assigned,...plannedAllocations.map(row=>({work_date:row.date,minutes:row.seconds/60}))],dateNow);
        const needsReconciliation=assigned.some(row=>row.snapshot_id!==forecast?.snapshotId);
        return { ...measurement,rateProvenance:line.rateProvenance??null,measurementScope:scope,designation:process?'required':definitions.get(line.id)?.designation,processKey:process?.key??null,processTaskId:process?.batchTaskId??null,finishedOutputBasis:line.finishedOutputBasis??null,finishedOutputQuantity:line.finishedOutputQuantity??null,laborQuantity:line.laborQuantity??null,laborBasis:line.laborBasis??null,id:line.id,name:line.name,phase:line.phase,status:confirmed?.status || audited?.status ||
          (assigned.length||plannedAllocations.length?'scheduled':'ready'),review:audited,completion:confirmed,progress:confirmed?.status==='completed'?100:audited?.progress??null,
          allocations:assigned,plannedAllocations,
          futureOnComplete:confirmed?.status==='completed' && (assigned.some(row=>row.work_date>=dateNow)||plannedAllocations.some(row=>row.date>=dateNow)),
          overdue:!confirmed && (assigned.some(row=>row.work_date<dateNow)||plannedAllocations.some(row=>row.date<dateNow)),
          needsReconciliation, unallocated:needsReconciliation?null:measurement.unallocated,
          potentialExcess:needsReconciliation?measurement.excess:null,excess:needsReconciliation?null:measurement.excess };
      });
      const applicableKeys=standardProcesses.keysFor(entry.batch);
      const checked=applicableKeys.filter(check=>entry.batch.checklist?.[check]).length;
      const legacyManaged=!plan&&legacyReceiptBatches.has(id);
      const legacyDone=Boolean(legacyManaged&&payload&&checked===applicableKeys.length&&linkedTasks.every(({task})=>task.completedDates?.length)&&requirements.every(req=>terminal.has(req.status)&&!(req.review?.reworkSeconds>0)));
      const marked=Boolean(record || requirements.some(req=>req.review)||legacyManaged);
      const tracked=Boolean(plan||forecast?.snapshotId || active.length || marked);
      const historical=archive.allArchived||!tracked && (row.schedule_date<dateNow || !permanent);
      const closed=legacyDone||(!plan?.transition?.bulk||record?.recordedAt>=plan.transition.recordedAt)&&terminal.has(record?.status) || (!legacyManaged&&requirements.length>0 && requirements.every(req=>terminal.has(req.status)&&!(req.review?.reworkSeconds>0)) && !forecast?.estimate?.pending?.length);
      const priority=record?.priority ?? Number(entry.batch.priority || 2);
      const generated=linkedTasks.filter(({task})=>!legacyArchive.fullyArchived(task,row.schedule_date));
      const standardRows=requirements.filter(req=>req.processKey);
      const legacyRows=standardProcesses.PROCESSES.map(process=>{
        const linked=requirements.find(req=>req.review?.checklistKey===process.key);
        return {id:linked?.id||'milestone:'+process.key,name:process.name,status:entry.batch.checklist?.[process.key]?'completed':'ready'};
      });
      for(const {task,field,index} of generated)legacyRows.push({id:task.batch_task_id||'generated:'+field+':'+index,name:task.text||'Manufacturing task',status:task.completedDates?.length?'completed':'ready'});
      for(const req of requirements)if(!legacyRows.some(line=>line.id===req.id)&&!['cancelled','closed','not_applicable'].includes(req.status))legacyRows.push({id:req.id,name:req.name,status:req.status});
      const worklist=archive.allArchived?[]:plan?standardRows.map(req=>({id:req.id,name:req.name,status:req.status})):legacyRows;
      const scheduledTasks=generated.map(({task,field,index})=>({name:task.text||'Manufacturing task',taskId:task.batch_task_id,id:task.processKey?(task.requirementId||standardRows.find(req=>req.processKey===task.processKey)?.id):task.batch_task_id||'generated:'+field+':'+index,
        date:task.scheduleDate||(!task.processKey&&task.assignments?.length?row.schedule_date:""),days:task.days,workDates:task.workDates,plannedLaborAllocations:task.plannedLaborAllocations,legacyArchivedDays:task.legacyArchivedDays,hours:task.totalHours,assignments:task.assignments||[],completed:task.processKey?Boolean(entry.batch.checklist?.[task.processKey]):Boolean(task.completedDates?.length),standard:Boolean(task.processKey)}));

      items.set(id,{id,permanent,name:entry.name,itemId:plan?.itemId??forecast?.itemId ?? null,processPlan:plan??null,brand:entry.type,
        cookDate:row.schedule_date,number:Number.isInteger(entry.index)?entry.index+1:null,quantity:entry.batch.units || null,basis:planningEstimate?.unit??forecast?.estimate?.scheduledBasis ?? profileBases.get(plan?.profileVersionId) ?? null,
        snapshotId:forecast?.snapshotId ?? null,version:forecast?.estimate?.version ?? null,profileVersionId:plan?.profileVersionId??snapshot?.profile_version_id ?? null,
        knownForecast:forecast?.legacyTimingRetired||forecast?.estimate?.knownLaborSeconds==null?null:forecast.estimate.knownLaborSeconds/3600,
        approvedForecast:forecast?.legacyTimingRetired||forecast?.stale||forecast?.estimate?.totalLaborSeconds==null?null:forecast.estimate.totalLaborSeconds/3600,
        status:record?.status || (historical?'unresolved':closed?'completed':'ready'),
        forecastStatus:!forecast?.estimate?'missing':forecast.stale?'stale':forecast.estimate.totalLaborSeconds==null?'incomplete':'complete',
        pending:forecast?.estimate?.pending || [],historical,closed,legacyDone,legacyManaged,priority,target:record?.target || null,review:record,
        generatedTaskIds:generatedTasks(parseCalendar(row.tasks)||{}).filter(({task})=>task.batch_id===id).map(({task})=>task.batch_task_id),
        reviewedLaborEntries:plan?[...(laborEntriesByBatch.get(id)?.values()||[])].filter(entry=>requirements.some(req=>req.id===entry.id&&req.measurementScope===entry.scope)):[],legacyProductionHistory:legacyHistory||null,legacyAssignmentsArchived:archive.allArchived,archivedAssignmentCount:archive.assignmentCount,archivedTasks:archive.archivedTasks.map(({task})=>task),checklist:{checked,total:applicableKeys.length,steps:entry.batch.checklist || {}},requirements,worklist,scheduledTasks,missingCalendar:Boolean(missingCalendar),
        planningEstimate:planningEstimate?{rows:planningEstimate.rows,unit:planningEstimate.unit,issues:planningEstimate.issues,full:planningEstimate.full?{valid:planningEstimate.full.valid,recordedAt:planningEstimate.full.recordedAt,remaining:planningEstimate.full.remaining,warning:planningEstimate.full.warning}:null}:null,
        warnings:[...(!plan&&!closed?['Legacy production batch: review transition to standard processes before new forecasting.']:[]),...(plan?.provisional?['Standard processes are assigned. Publish and review a product profile before measured average eligibility.']:[]),...(planningEstimate?.issues||[]),...(legacyHistory?.schedulingConflict?['Original legacy assignments span multiple dates. Review standard process scheduling.']:[]),...(checked?['Checklist activity requires review before confirming specific requirements.']:[]),
          ...(!permanent?['This legacy batch needs a permanent calendar identity before it can be scheduled or reviewed here.']:[]),
          ...(missingCalendar?['This batch is retained from forecast or review history. Its current calendar entry is unavailable.']:[]),
          ...(forecast?.legacyTimingRetired?['Legacy historical timing retired; review a revised standardized forecast.']:!forecast?.estimate?['No usable saved forecast or unresolved product mapping.']:[])]});
    }
    for(const id of duplicates) {
      const item=items.get(id);item.warnings.push('The permanent batch ID has multiple calendar owners. Resolve the calendar identity before scheduling.');
      item.forecastStatus='unresolved';item.duplicate=true;
    }
    return [...items.values()];
  }

  function linkedQuantities(batch,output) {
    const quantities={};
    for(const req of batch.requirements) {
      const standardLink=req.processTaskId&&req.laborBasis&&req.laborBasis===req.finishedOutputBasis&&
        req.laborQuantity>0&&req.laborQuantity===req.finishedOutputQuantity?{taskId:req.processTaskId,basis:req.laborBasis,factor:1}:null;
      const link=req.review?.outputLink||standardLink;
      if(!link)continue;
      const groups=(output?.groups||[]).filter(row=>row.batch_task_id===link.taskId&&row.basis===link.basis);
      if(groups.length===1&&!groups[0].possibleDuplicates&&Number.isFinite(groups[0].accepted)&&groups[0].accepted>=0) quantities[req.id]={confirmed:true,basis:req.laborBasis,
        completed:groups[0].accepted*link.factor,source:'linked_output',recordedAt:groups[0].recorded_at??null};
    }
    return quantities;
  }

  async function progressSummaries(rows) {
    const batches=rows.filter(row=>row.permanent&&!row.duplicate);
    const ids=batches.map(row=>row.id);
    if(!ids.length)return new Map();
    const [history,actual,journal,outputs]=await Promise.all([
      snapshots.progressHistory?.(batches.map(row=>({id:row.id,state:row.missingCalendar?null:
        batchInput({id:row.id,item_id:row.itemId,units:row.quantity,processPlan:row.processPlan}).state})))||
        Promise.all(batches.map(async row=>[row.id,(await snapshots.history(row.id)).snapshots])).then(entries=>new Map(entries)),
      labor.batchActuals?.(ids,batches)||Promise.all(batches.map(async row=>[row.id,await labor.batchActual(row.id,row.itemId)])).then(entries=>new Map(entries)),
      scheduleHistory(ids),evidence.progressOutput?.(ids)||new Map()
    ]);
    const allocations=new Map();
    // The authoritative receipt contains an inclusive process total. Only add
    // the portion not already accounted for by employee sessions.
    for(const batch of batches.filter(row=>row.reviewedLaborEntries?.length)){
      const allocation=await laborAllocation.model({batch,checklistConfirmations:[{laborEntries:batch.reviewedLaborEntries}]});
      allocations.set(batch.id,allocation);
    }
    return new Map(batches.map(batch=>[batch.id,calculateManufacturingProgress({batch,snapshots:history.get(batch.id),
      actual:actual.get(batch.id),laborAllocation:allocations.get(batch.id),output:outputs.get(batch.id),reviewedQuantities:linkedQuantities(batch,outputs.get(batch.id)),
      schedule:journal.get(batch.id),today:facilityDay()})]));
  }

  async function performance(query={}) {
    const from=date(query.from,false),to=date(query.to,false);
    if(from>to||Date.parse(to)-Date.parse(from)>366*86400000)throw fail('Choose a date range of up to one year.');
    const page=Number(query.page||1);
    if(!Number.isSafeInteger(page)||page<1)throw fail('Choose a valid page.');
    const contains=(value,filter)=>String(value??'').toLowerCase().includes(String(filter??'').trim().toLowerCase());
    const eligible=(await catalog()).filter(row=>row.permanent&&row.cookDate>=from&&row.cookDate<=to&&
      contains(row.name,query.product)&&(!query.brand||row.brand===query.brand)&&contains(row.id,query.batch)&&
      (!query.phase&&!query.requirement||row.requirements.some(req=>(!query.phase||req.phase===query.phase)&&contains(req.name,query.requirement))));
    const rows=[...(await progressSummaries(eligible)).values()].filter(model=>
      (!query.status||model.classification===query.status)&&(!query.version||String(model.currentForecast?.version)===String(query.version)))
      .sort((a,b)=>b.schedule.observedCookDate.localeCompare(a.schedule.observedCookDate)||a.batchId.localeCompare(b.batchId));
    const sorting={product:(a,b)=>a.product.localeCompare(b.product),
      actual:(a,b)=>(b.expected.actualSeconds??-Infinity)-(a.expected.actualSeconds??-Infinity),
      variance:(a,b)=>(b.variance.finalizedRevisedVariance??-Infinity)-(a.variance.finalizedRevisedVariance??-Infinity)};
    if(Object.hasOwn(sorting,query.sort))rows.sort(sorting[query.sort]);
    return {total:rows.length,page,rows:rows.slice((page-1)*20,page*20),groups:aggregatePerformance(rows),summary:performanceTotals(rows),
      coverage:{eligible:rows.filter(row=>row.finalizedComplete).length,completed:rows.filter(row=>row.classification==='completed').length}};
  }

  async function requirementPerformance(query) {
    const page=await performance(query);
    const completed=page.rows.filter(row=>row.finalizedComplete);
    const detailed=[];
    for(let start=0;start<completed.length;start+=4) {
      const slice=completed.slice(start,start+4);
      const loaded=await Promise.all(slice.map(async model=>(await details(model.batchId)).progress));
      detailed.push(...loaded);
    }
    return {page:page.page,eligibleBatches:completed.length,rows:aggregateRequirementPerformance(detailed,query.phase,query.requirement)};
  }

  async function workload(query={},suppliedDashboard=null){
    const from=date(query.from,false),to=date(query.to,false);
    require('./production-availability').daysBetween(from,to,42);
    const [items,calendar,facility]=await Promise.all([catalog(),calendarRows(),suppliedDashboard||capacity.dashboard(from,to)]);
    const relevant=items.filter(batch=>!batch.historical&&(!batch.closed||batch.cookDate>=from&&batch.cookDate<=to||batch.requirements.some(req=>req.review?.reworkSeconds>0||req.allocations.some(entry=>entry.work_date>=from&&entry.work_date<=to))));
    const progress=await progressSummaries(relevant);
    const completedLegacyTasks=new Set(calendar.flatMap(day=>generatedTasks(parseCalendar(day.tasks)).filter(({task})=>!task.processKey&&task.completedDates?.length&&uuid(task.batch_task_id)).map(({task})=>task.batch_task_id)));
    const tasks=require('./production-capacity').legacyAllocations(calendar,parseCalendar,'0001-01-01','9999-12-31',()=>null).filter(task=>!completedLegacyTasks.has(task.taskId));
    for(const day of calendar)for(const task of generatedTasks(parseCalendar(day.tasks)).map(entry=>entry.task)){
      if(task.processKey&&task.requirementId&&!Array.isArray(task.plannedLaborAllocations)&&/^\d{4}-\d{2}-\d{2}$/.test(task.scheduleDate||'')&&!tasks.some(row=>row.taskId===task.batch_task_id)){
        const activeEstimate=items.find(batch=>batch.id===task.batch_id)?.planningEstimate?.rows.find(line=>line.id===task.requirementId);
        tasks.push({date:task.scheduleDate,taskId:task.batch_task_id,batchId:task.batch_id,requirementId:task.requirementId,processKey:task.processKey,hours:0,unresolved:false,confirmedDate:(task.generatedTaskPlanned===true||activeEstimate?.laborSeconds!=null)&&Number(task.days||1)===1});
      }
    }
    return require('./production-workload').calculateWorkload({batches:relevant,progress,calendarTasks:tasks,capacity:facility,today:location==='NY'?new Intl.DateTimeFormat('en-CA',{timeZone:'America/New_York',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock()):centralDay(clock()),location,filters:query});
  }

  async function planning(from,to) {
    date(from,false); date(to,false);
    if(from>to||Date.parse(to)-Date.parse(from)>42*86400000)throw fail('Choose up to six weeks.');
    const rows=(await catalog()).filter(row=>!row.historical&&(!row.closed||row.requirements.some(req=>req.review?.reworkSeconds>0||
      req.allocations.some(entry=>entry.work_date>=from&&entry.work_date<=to)))&&
      (row.cookDate<=to||row.requirements.some(req=>req.allocations.some(entry=>entry.work_date>=from&&entry.work_date<=to))));
    const legacy=new Set(rows.filter(row=>!row.processPlan).map(row=>row.id));
    return [...(await progressSummaries(rows)).values()].map(model=>{
      const reference=legacy.has(model.batchId);
      return {batchId:model.batchId,product:model.product,cookDate:model.schedule.cookDate,pending:model.schedule.pending,
        legacyReference:reference,originalSeconds:model.originalForecast?.seconds??null,
        forecastSeconds:reference?null:model.currentForecast?.seconds??null,
        remaining:reference?{...model.remaining,seconds:null,complete:false,uncertain:true}:model.remaining,
        requirements:model.requirements.map(({id,name,futureSeconds,coveredSeconds,gapSeconds,excessAllocationSeconds,remaining})=>
          ({id,name,futureSeconds,coveredSeconds:reference?null:coveredSeconds,gapSeconds:reference?null:gapSeconds,
            excessAllocationSeconds:reference?null:excessAllocationSeconds,remaining:reference?{...remaining,seconds:null,uncertain:true}:remaining}))};
    });

  }

  async function board(query={}) {
    const rows=await catalog();
    const search=String(query.q||'').trim().toLowerCase();
    const from=query.from?date(query.from,false):null, to=query.to?date(query.to,false):null;
    const work=query.work?date(query.work,false):null;
    const page=Number(query.page||1);
    if(!Number.isSafeInteger(page)||page<1) throw fail('Choose a valid page.');
    const match=rows.filter(row=>{
      if(search && ![row.name,row.id,...row.requirements.map(req=>req.name)].some(value=>value.toLowerCase().includes(search))) return false;
      if(query.brand && row.brand!==query.brand || from && row.cookDate<from || to && row.cookDate>to) return false;
      if(query.priority && row.priority!==Number(query.priority)) return false;
      if(query.forecast && row.forecastStatus!==query.forecast) return false;
      if(row.legacyAssignmentsArchived&&!['historical','all','closed'].includes(query.scope))return false;
      if(query.scope==='historical' ? !row.historical : query.scope==='closed' ? !row.closed : !['all','future'].includes(query.scope) && (row.closed||(row.historical&&query.workspace!=='exceptions'))) return false;
      if(query.status || query.phase || query.requirement || work || query.allocation) return row.requirements.some(req=>{
        if(query.status && req.status!==query.status || query.phase && req.phase!==query.phase ||
          query.requirement && !req.name.toLowerCase().includes(String(query.requirement).toLowerCase()) ||
          work && !req.allocations.some(entry=>entry.work_date===work)) return false;
        return !query.allocation || {unallocated:req.allocated===0 && req.unallocated>0,partial:req.allocated>0 && req.unallocated>0,
          overdue:req.overdue,review:req.needsReconciliation}[query.allocation];
      }) || (!query.phase && !query.requirement && !work && !query.allocation && row.status===query.status);
      return true;
    });
    match.sort((a,b)=>a.priority-b.priority || Number(b.requirements.some(r=>r.overdue))-Number(a.requirements.some(r=>r.overdue)) ||
      (a.target||'9999').localeCompare(b.target||'9999') || a.cookDate.localeCompare(b.cookDate));
    const exception=query.workspace==='exceptions';
    const summary=await progressSummaries(exception||query.progress?match:match.slice((page-1)*20,page*20));
    const filtered=query.progress?match.filter(row=>{
      const progress=summary.get(row.id);
      if(!progress)return false;
      return {overrun:progress.variance.actualOverApprovedSeconds>0||progress.variance.projectedVariance>0,
        exceeded:progress.variance.actualOverApprovedSeconds>0,
        confirmation:progress.expected.milestones.some(step=>step.needsConfirmation),
        incomplete:!progress.remaining.complete,overdue:progress.schedule.overdueCook||progress.variance.overdueRequirementIds.length>0,
        completed:progress.classification==='completed',closed:progress.classification==='administrative_or_unresolved_closure'}[query.progress];
    }):match;
    if(exception) {
      const today=facilityDay();
      const order=Object.keys(workState.exceptionLabels);
      const assessed=filtered.map(batch=>{
        const progress=summary.get(batch.id);
        return {...batch,progress,exception:workState.assess(batch,progress,today)};
      }).filter(batch=>{
        if(query.scope==='future')return batch.cookDate>today&&!batch.exception.active;
        if(['all','historical','closed'].includes(query.scope))return true;
        if(batch.worklist?.length&&batch.worklist.every(row=>terminal.has(row.status))&&!batch.requirements.some(req=>req.review?.reworkSeconds>0))return false;
        return batch.exception.active||!batch.historical&&batch.exception.issues.includes('overdue');
      });
      assessed.sort((a,b)=>order.indexOf(a.exception.group)-order.indexOf(b.exception.group)||a.priority-b.priority||
        (a.exception.oldest||a.cookDate).localeCompare(b.exception.oldest||b.cookDate)||a.id.localeCompare(b.id));
      const totals=Object.fromEntries(order.map(key=>[key,assessed.filter(batch=>batch.exception.group===key||batch.exception.issues.includes(key)).length]));
      const selected=query.exception?assessed.filter(batch=>batch.exception.group===query.exception||batch.exception.issues.includes(query.exception)):assessed;
      const known=selected.filter(batch=>batch.progress?.remaining.knownSeconds!=null);
      return {total:selected.length,page,pageSize:20,rows:selected.slice((page-1)*20,page*20),
        totals,labels:workState.exceptionLabels,knownSeconds:known.length?known.reduce((sum,batch)=>sum+batch.progress.remaining.knownSeconds,0):null,
        incomplete:selected.filter(batch=>!batch.progress?.remaining.complete).length};
    }
    return {total:filtered.length,page,pageSize:20,rows:filtered.slice((page-1)*20,page*20).map(row=>({...row,progress:summary.get(row.id)}))};
  }
  async function rescheduleReviewVersion(id,tx) {
    return digest((await reviews(id,tx)).map(row=>[row.requirement_id,row.revision]).sort());
  }
  async function findBatch(id) {
    if(!uuid(id)) throw fail('Choose a permanent batch ID.');
    const batch=(await catalog()).find(row=>row.id===id);
    if(!batch) throw fail('Batch not found.',404);
    return batch;
  }
  async function details(id,{skipPreview=false}={}) {
    const batch=await findBatch(id);
    const history=await snapshots.history(id);
    let currentPreview=null;
    if(!skipPreview && history.batch?.processPlan?.profileVersionId===history.snapshots[0]?.profile_version_id && history.snapshots[0]?.reviewNeeded && history.batch.itemId===history.snapshots[0].item_id) {
      const latest=history.snapshots[0];
      currentPreview=await profiles.forecastPreview(latest.profile_version_id,{batchId:id,batchQuantity:history.batch.quantity,
        apply:latest.estimate.apply,skip:latest.estimate.skip,occurrences:latest.estimate.occurrences}).catch(()=>null);
    }
    let actual=null,output=null, attribution=null,evidenceWarning=null;
    if(batch.itemId) {
      const data=await Promise.allSettled([labor.batchActual(id,batch.itemId,batch),evidence.output(id),batch.processPlan?.transition?.bulk?null:evidence.attributedBatch?.(id,true),labor.batchPhaseActual?.(id,batch)]);
      actual=data[0].status==='fulfilled'?data[0].value:null;
      output=data[1].status==='fulfilled'?data[1].value:null;
      attribution=data[2].status==='fulfilled'?data[2].value:null;
      if(data[3].status==='fulfilled'&&data[3].value)attribution={...attribution,phase:data[3].value};
      if(data.some(row=>row.status==='rejected')) evidenceWarning='Some actual labor or output evidence could not be retrieved.';
    }else if(batch.processPlan){
      try{actual=await labor.batchActual(id,null,batch);}catch{evidenceWarning='Actual employee labor could not be retrieved.';}
    }
    const original=history.snapshots.at(-1),latest=history.snapshots[0];
    const left=new Map((original?.estimate.rows||[]).map(row=>[row.id,row]));
    const right=new Map((latest?.estimate.rows||[]).map(row=>[row.id,row]));
    const reconciliation=[...new Set([...left.keys(),...right.keys()])].map(id=>{
      const a=left.get(id),b=right.get(id);
      return {id,name:b?.name||a.name,original:a?.laborSeconds??null,latest:b?.laborSeconds??null,
        change:!a?'added':!b?'removed':a.laborBasis!==b.laborBasis?'basis changed':a.laborSeconds!==b.laborSeconds?'estimate changed':'unchanged'};
    });
    const [journal,grouped]=await Promise.all([scheduleHistory([id]),evidence.progressOutput?.([id])||new Map()]);
    const schedule=journal.get(id)||[];
    const result={batch,history:history.snapshots,currentPreview,actual,output,evidenceWarning,reconciliation,
      checklistConfirmations:await confirmations?.history(id) || [],
      reviews:(await allSql('SELECT * FROM production_work_reviews WHERE batch_id=? ORDER BY recorded_at DESC,revision DESC LIMIT 100',[id])).map(row=>({requirementId:row.requirement_id,...review(row)}))};
    if(batch.processPlan)result.laborAllocation=await laborAllocation.model(result);
    result.progress=calculateManufacturingProgress({batch,snapshots:history.snapshots,actual,laborAllocation:result.laborAllocation,output,attribution,reviewedQuantities:linkedQuantities(batch,grouped.get(id)),schedule,today:facilityDay()});
    if(batch.processPlan){
      result.measurementProfile=await profiles.find(batch.profileVersionId).catch(()=>null);
      const sessions=await allSql('SELECT * FROM production_labor_effective_sessions WHERE batch_id=? ORDER BY id',[id]);
      const overlaps=await allSql(`SELECT 1 FROM production_labor_effective_sessions s JOIN production_labor_sessions other
        ON s.employee_id=other.employee_id AND s.id<>other.id AND julianday(other.started_at)<julianday(s.finished_at)
        AND (other.finished_at IS NULL OR julianday(other.finished_at)>julianday(s.started_at)) WHERE s.batch_id=? LIMIT 1`,[id]);
      result.measurementEligibility=require('./production-average-measurements').standardizedEligibility(result,sessions,overlaps.length>0);
    }
    return result;
  }

  function conflicts(rows,requirementId,workDate) {
    const current=rows.get(requirementId);
    const warnings=[];
    for(const dependency of current?.dependencies || []) {
      const prior=rows.get(dependency.id);
      if(prior?.status!=='completed') warnings.push('Confirmed prerequisite is not completed: '+(prior?.name || dependency.id));
      else if(dependency.waitHours>0) {
        if(!prior.completedAt) {
          warnings.push('Prerequisite completion time is unknown. Confirm the waiting period.');
          continue;
        }
        const ready=Date.parse(prior.completedAt)+dependency.waitHours*3600000;
        if(ready>Date.parse(centralMidnight(workDate))) warnings.push(ready>=Date.parse(centralMidnight(nextDay(workDate)))
          ? 'Confirmed waiting period extends beyond the work date.'
          : 'The waiting period ends during this work date. Confirm the start time separately.');
      }
    }
    return warnings;
  }
  function reviewedMap(rows) {return new Map(rows.map(row=>[row.requirement_id,review(row)]));}
  function applyChecklist(rows,checklist,observation,batchId) {
    for(const [id,current] of rows) {
      const merged=completion(current,checklist,observation,batchId);
      if(merged)rows.set(id,{...current,...merged});
    }
    return rows;
  }
  async function guard({body,tx}) {
    let rows=reviewedMap(await reviews(body.batchId,tx));
    if([...rows.values()].some(row=>row.checklistKey)) {
      const record=(await calendarRows()).flatMap(row=>batches(parseCalendar(row.tasks))).find(entry=>entry.batch.batch_id===body.batchId);
      rows=applyChecklist(rows,record?.batch.checklist,await checklistEvidence(body.batchId,tx),body.batchId);
    } else rows=applyChecklist(rows,null,new Map(),body.batchId);
    if(terminal.has(rows.get(batchKey)?.status)||terminal.has(rows.get(body.requirementId)?.status)) throw fail('Reopen the reviewed work before scheduling it.',409);
    const warnings=conflicts(rows,body.requirementId,body.workDate);
    if(warnings.length && !text(body.override,1000)) throw fail(warnings.join(' ')+' Enter a reviewed override to continue.',409);
  }

  async function saveReview(id,body) {
    const batch=await findBatch(id);
    if(batch.duplicate) throw fail('Resolve duplicate batch identity before recording review.',409);
    const requirement=body.requirementId || batchKey;
    const line=batch.requirements.find(req=>req.id===requirement);
    if(requirement!==batchKey && !line) throw fail('Choose an existing requirement.');
    if(!uuid(body.requestId) || !states.includes(body.status)) throw fail('Choose a valid lifecycle status and request ID.');
    const reason=text(body.reason,1000);
    if(!reason) throw fail('Enter the review reason.');
    const target=body.target ? date(body.target,false):null;
    const checklistKey=body.checklistKey || null;
    if(checklistKey && (requirement===batchKey || !KEYS.includes(checklistKey))) throw fail('Choose a checklist step for an individual requirement.');
    const progress=body.progress ?? null;
    if(progress!=null && (requirement===batchKey || ![0,25,50,75].includes(progress))) throw fail('Choose an approximate progress milestone. Confirm completion separately.');
    const setupComplete=body.setupComplete??null, reworkSeconds=body.reworkSeconds??null;
    const reviewedRemainingSeconds=body.reviewedRemainingSeconds??null;
    if(reviewedRemainingSeconds!==null && (!line?.measurementScope||!text(body.evidence,1000)||
      typeof reviewedRemainingSeconds!=='number'||!Number.isFinite(reviewedRemainingSeconds)||reviewedRemainingSeconds<0||
      line.forecast==null||reviewedRemainingSeconds>line.forecast*3600||['not_started','completed'].includes(body.status)))
      throw fail('Enter a reviewed remaining estimate within the requirement forecast and cite its progress evidence.');
    if(setupComplete!==null && (requirement===batchKey||typeof setupComplete!=='boolean') ||
       reworkSeconds!==null && (requirement===batchKey||typeof reworkSeconds!=='number'||!Number.isFinite(reworkSeconds)||reworkSeconds<0||reworkSeconds>360000000))
      throw fail('Enter valid reviewed setup or additional labor.');
    let quantityEvidence=null,outputLink=null;
    if(body.quantityEvidence!=null || body.outputLink!=null) {
      if(!line?.measurementScope||!text(body.evidence,1000)||body.quantityEvidence&&body.outputLink)
        throw fail('Supply a current requirement and a review reference for one quantity evidence source.');
      if(body.quantityEvidence) {
        const {completed,basis}=body.quantityEvidence;
        if(typeof completed!=='number'||!Number.isFinite(completed)||completed<0||completed>1e12||basis!==line.laborBasis||
           basis==='occurrence'&&!Number.isSafeInteger(completed)) throw fail('Enter a compatible reviewed labor quantity.');
        quantityEvidence={completed,basis,confirmed:true,source:'administrative_review'};
      } else {
        const {taskId,basis,factor}=body.outputLink;
        if(!batch.generatedTaskIds.includes(taskId)||typeof basis!=='string'||!basis.trim()||basis.length>60||
           typeof factor!=='number'||!Number.isFinite(factor)||factor<=0||factor>1e12||line.laborBasis==='occurrence'||basis.trim()===line.laborBasis&&factor!==1)
          throw fail('Choose a linked generated task and compatible reviewed output conversion.');
        outputLink={taskId,basis:basis.trim(),factor};
      }
    }
    const employeeId=body.employeeId ?? null;
    if(employeeId!=null && (body.status!=='completed'||!Number.isSafeInteger(employeeId)||employeeId<1)) throw fail('Choose a known employee for a completed requirement.');
    const completedAt=body.completedAt || null;
    if(completedAt && (body.status!=='completed'||typeof completedAt!=='string'||
      !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(completedAt)||!Number.isFinite(Date.parse(completedAt))||
      new Date(completedAt).toISOString()!==completedAt||completedAt>clock().toISOString())) throw fail('Enter a valid past UTC completion timestamp.');
    const priority=body.priority==null?null:Number(body.priority);
    if(priority!=null && ![1,2,3].includes(priority)) throw fail('Choose priority 1, 2 or 3.');
    const dependencies=body.dependencies ?? [];
    if(!Array.isArray(dependencies)||dependencies.length>25 || new Set(dependencies.map(row=>row?.id)).size!==dependencies.length ||
      dependencies.some(row=>!row || row.id===requirement || !batch.requirements.some(req=>req.id===row.id) ||
        typeof row.waitHours!=='number'||!Number.isFinite(row.waitHours)||row.waitHours<0||row.waitHours>8760)) throw fail('Choose distinct valid prerequisites and waiting hours.');
    if(requirement===batchKey && dependencies.length) throw fail('Dependencies apply to individual requirements.');
    const key=digest([id,body]);
    return withTransaction(async tx=>{
      const prior=await getSql('SELECT * FROM production_work_reviews WHERE request_id=?',[body.requestId],tx);
      if(prior) {
        if(prior.digest!==key) throw fail('This request ID has already been used.',409);
        return review(prior);
      }
      await rescheduleGuard(id,tx);
      const current=reviewedMap(await reviews(id,tx));
      if(checklistKey && [...current].some(([other,record])=>other!==requirement && record.checklistKey===checklistKey)) {
        throw fail('This checklist step is already explicitly assigned to another requirement.',409);
      }
      if(outputLink && [...current].some(([other,record])=>other!==requirement&&record.outputLink?.taskId===outputLink.taskId&&record.outputLink.basis===outputLink.basis))
        throw fail('That output evidence is already associated with another requirement.',409);
      if(employeeId!=null && !await getSql('SELECT id FROM employee_choices WHERE id=?',[employeeId],tx)) throw fail('The completion employee could not be found.');
      const revision=current.get(requirement)?.revision || 0;
      if(revision!==body.revision) throw fail('This review changed. Reload before saving.',409);
      const now=clock().toISOString();
      current.set(requirement,{dependencies});
      function reaches(start,visited=new Set()) {
        if(start===requirement) return true;
        if(visited.has(start)) return false;
        visited.add(start);
        return (current.get(start)?.dependencies||[]).some(row=>reaches(row.id,visited));
      }
      if(dependencies.some(row=>reaches(row.id))) throw fail('These prerequisites would form a dependency loop.');
      const future=(await capacity.allocationRows(tx)).filter(row=>row.batch_id===id && row.work_date>=centralDay(clock()) &&
        (requirement===batchKey||row.requirement_id===requirement));
      const closing=terminal.has(body.status) || Boolean(checklistKey && batch.checklist.steps[checklistKey]);
      if(closing && future.length) {
        if(!['keep','cancel'].includes(body.disposition) || body.futureToken!==digest(future.map(row=>[row.allocation_id,row.revision]).sort())) {
          throw fail('Future allocations require explicit disposition. Reload and review the current allocations.',409);
        }
        if(body.disposition==='cancel') await capacity.cancelReviewed(future,reason,now,tx);
      }
      const value={status:body.status,reason,priority,target,dependencies,name:line?.name,phase:line?.phase,
        evidence:text(body.evidence,1000),disposition:body.disposition || null,affectedAllocations:closing?future.map(row=>row.allocation_id):[],
        checklistKey,setupComplete,reworkSeconds,reviewedRemainingSeconds,quantityEvidence,outputLink,measurementScope:line?.measurementScope??null,
        progressSource:'administrative_review',progress:body.status==='completed'?100:progress,employeeId,completedAt:body.status==='completed'?completedAt||now:null,
        batchMetadata:{name:batch.name,cookDate:batch.cookDate,brand:batch.brand,quantity:batch.quantity}};
      await runSql('INSERT INTO production_work_reviews VALUES (?,?,?,?,?,?,?,?)',
        [randomUUID(),id,requirement,revision+1,body.requestId,key,now,JSON.stringify(value)],tx);
      return {...value,revision:revision+1,recordedAt:now};
    });
  }
  async function allocationPreview(body) {
    const batch=await findBatch(body.batchId);
    const line=batch.requirements.find(row=>row.id===body.requirementId);
    if(!line || batch.duplicate || body.snapshotId!==batch.snapshotId || batch.forecastStatus==='stale') throw fail('Choose a current saved forecast requirement.');
    const work=date(body.workDate,false);
    if(typeof body.hours!=='number'||!Number.isFinite(body.hours)||body.hours<=0||body.hours>100000) throw fail('Enter positive allocated hours.');
    const rows=await capacity.allocationRows();
    const prior=body.allocationId && rows.find(row=>row.allocation_id===body.allocationId);
    if(body.allocationId && (!prior || prior.revision!==body.revision || prior.batch_id!==batch.id)) throw fail('Allocation changed. Reload before previewing.',409);
    const current=await capacity.dashboard(work,work);
    const projection={allocation_id:prior?.allocation_id || null,batch_id:batch.id,requirement_id:line.id,snapshot_id:batch.snapshotId,
      work_date:work,minutes:body.hours*60,employee_id:body.employeeId??null,legacy_task_id:body.legacyTaskId || null};
    const proposed=await capacity.dashboard(work,work,null,projection);
    const warning=conflicts(applyChecklist(reviewedMap(await reviews(batch.id)),batch.checklist.steps,
      await checklistEvidence(batch.id),batch.id),line.id,work);
    const impacted=proposed.days[0].workers.find(row=>row.id===body.employeeId);
    if(impacted?.overAllocated) warning.push('The selected employee would be over-allocated.');
    if(proposed.days[0].capacity.shortage>0) warning.push('This would exceed known available production capacity.');
    if(terminal.has(line.status)||batch.closed) warning.push('Reopen the reviewed work before scheduling.');
    if(prior && prior.work_date!==work) {
      const previousLine=batch.requirements.find(row=>row.id===prior.requirement_id);
      if(batch.closed||terminal.has(previousLine?.status)||terminal.has(line.status))
        throw fail('Completed or closed work retains its assigned date. Schedule separately reviewed unfinished work.',409);
      if(previousLine?.progress>0||['partial','in_progress'].includes(previousLine?.status)||prior.work_date<centralDay(clock())) {
        warning.push('Review the outstanding hours before moving this allocation. Preserve previously performed work on its original date.');
      }
      const old=await capacity.dashboard(prior.work_date,prior.work_date,null,projection);
      return {before:current.days[0],after:proposed.days[0],originAfter:old.days[0],warning};
    }
    return {before:current.days[0],after:proposed.days[0],warning};
  }
  async function saveAllocation(body) {
    const receipt=uuid(body.requestId) && await getSql('SELECT id FROM production_capacity_requests WHERE id=?',[body.requestId]);
    if(!receipt && !body.cancelled) {
      const preview=await allocationPreview(body);
      if(preview.warning.length && !text(body.override,1000)) throw fail(preview.warning.join(' ')+' Enter a reviewed override.',409);
    }
    return capacity.allocation(body);
  }

  async function employeeProgress(id,admin=false) {
    const batch=await findBatch(id);
    if(batch.duplicate||batch.missingCalendar||batch.processPlan&&batch.forecastStatus==='stale')throw fail('This batch needs administrative review.',409);
    const model=employeeChecklist(batch,await readChecklistRevision?.(batch.cookDate));
    if(!admin)return model;
    const detail=await details(id);
    const people=await allSql('SELECT id,name FROM employee_choices WHERE active=1 ORDER BY name');
    return {...model,people,quantity:batch.quantity,basis:batch.basis,progress:detail.progress,
      audit:await confirmations.history(id),reviews:detail.reviews};
  }

  function employeeChecklist(batch,calendarRevision) {
    const preceding=[];
    const rows=batch.requirements.map(row=>{
      const open=!terminal.has(row.status);
      const active=open && Boolean(row.measurementScope);
      const priorSteps=batch.processPlan?batch.requirements.filter(prior=>row.review?.dependencies?.some(dep=>dep.id===prior.id)&&prior.status!=='completed').map(prior=>({id:prior.id,name:prior.name})):preceding.slice();
      const model={id:row.id,name:row.name,phase:row.phase,status:row.status,progress:row.progress,designation:row.designation,
        completionUnconfirmed:Boolean(active&&batch.planningEstimate?.full?.valid),
        additionalWork:Boolean(active&&batch.planningEstimate?.full?.valid&&batch.planningEstimate.full.remaining?.[row.processKey]>0),
        sequenceStatus:active?(priorSteps.length?'pending':'ready'):row.status,
        preceding:active?priorSteps:[],revision:row.review?.revision??0,checklistKey:row.review?.checklistKey??null,
        editable:Boolean(row.measurementScope)&&(!batch.closed&&open||row.completion?.source==='reviewed checklist link')};
      if(active && row.designation==='required') preceding.push({id:row.id,name:row.name});
      return model;
    });
    const sequenceRevision=digest([batch.id,batch.snapshotId,calendarRevision,rows.map(row=>[row.id,row.status,row.revision,row.preceding.map(r=>r.id)])]);
    return {id:batch.id,product:batch.name,cookDate:batch.cookDate,closed:batch.closed,calendarRevision,sequenceRevision,calendarChecklist:batch.checklist.steps,notApplicable:batch.processPlan?.processes.filter(row=>!row.applicable).map(row=>row.name)||[],rows};
  }

  async function confirmSequence(id,body,key,admin) {
    const replay=await confirmations.get(body.requestId);
    if(replay) {
      if(replay.batchId!==id||replay.digest!==key)throw fail('This request ID has already been used.',409);
      return employeeProgress(id);
    }
    const batch=await findBatch(id);
    const calendarRevision=await readChecklistRevision(batch.cookDate);
    const model=employeeChecklist(batch,calendarRevision);
    const bulk=admin && body.markAll===true;
    const eligible=model.rows.filter(line=>line.editable&&!terminal.has(line.status)&&
      line.designation==='required'&&line.checklistKey!=='finalCountEnteredMetrc');
    const row=bulk?eligible.at(-1):model.rows.find(line=>line.id===body.requirementId);
    if(batch.duplicate||batch.missingCalendar||batch.closed||batch.processPlan&&batch.forecastStatus==='stale'||
        (!batch.profileVersionId&&!batch.processPlan)||!row?.editable||row.id!==body.requirementId||terminal.has(row.status)||row.revision!==body.revision||
        body.sequenceRevision!==model.sequenceRevision||body.calendarRevision!==calendarRevision) {
      throw fail('The checklist changed. Refresh it before confirming.',409);
    }
    const preceding=bulk?eligible.slice(0,-1).map(line=>line.id):row.preceding.map(line=>line.id);
    if(batch.processPlan&&preceding.length&&!bulk){
      // Dependencies with a required waiting period cannot be satisfied by a simultaneous confirmation.
      const dependencies=batch.requirements.find(line=>line.id===row.id)?.review?.dependencies||[];
      if(dependencies.some(dep=>dep.waitHours>0&&preceding.includes(dep.id)))throw fail('Complete the prerequisite and observe its required waiting period first.',409);
    }
    if(batch.processPlan){
      const completing=new Set([...preceding,row.id]);
      for(const id of completing){const line=batch.requirements.find(req=>req.id===id);
        for(const dep of line?.review?.dependencies||[]){const prior=batch.requirements.find(req=>req.id===dep.id);
          if(dep.waitHours>0&&(!prior?.completion?.completedAt||Date.parse(prior.completion.completedAt)+dep.waitHours*3600000>clock().getTime()))throw fail('A required process waiting period has not elapsed.',409);
          if(prior?.status!=='completed'&&!completing.has(dep.id))throw fail('Confirm the prerequisite process first.',409);
        }
      }
    }
    if(JSON.stringify(body.confirmedPreceding ?? [])!==JSON.stringify(preceding)) {
      throw fail('Confirm the preceding incomplete tasks before continuing.',409);
    }
    await rescheduleGuard(id);
    const tasks=[...preceding,row.id].map(requirementId=>{
      const line=batch.requirements.find(req=>req.id===requirementId);
      return {id:line.id,name:line.name,scope:line.measurementScope,checklistKey:line.review?.checklistKey??null,
        direct:line.id===row.id};
    });
    try { await saveConfirmation({operationId:body.requestId,digest:key,batchId:id,cookDate:batch.cookDate,
      profileVersionId:batch.profileVersionId,snapshotId:batch.snapshotId,employeeId:body.employeeId,
      recordedAt:clock().toISOString(),actor:admin?'administrator':'employee',directTaskId:row.id,precedingTaskIds:preceding,tasks},calendarRevision); }
    catch(error) {
      if(error.status!==409 || (await confirmations.get(body.requestId))?.digest!==key) throw error;
    }
    return employeeProgress(id);
  }

  const reconciliationQueues=new Map();
  async function administrativeCompletion(id) {
    const batch=(await catalog()).find(row=>row.id===id);
    if(!batch||batch.duplicate||batch.missingCalendar)throw fail('Choose an existing calendar batch.',409);
    const calendarRevision=await readChecklistRevision(batch.cookDate);
    if(batch.processPlan){
      const detail=await details(id);
      if(calendarRevision!==await readChecklistRevision(batch.cookDate))throw fail('The checklist changed. Reload before editing.',409);
      const names=new Map((await allSql('SELECT id,name FROM employee_choices')).map(row=>[row.id,row.name]));
      for(const row of detail.batch.requirements)if(row.completion?.employeeId)row.completion.employeeName=names.get(row.completion.employeeId);
      return {...detail,batch:{...detail.batch,requirements:detail.batch.requirements.filter(row=>row.processKey)},calendarRevision};
    }
    const calendar=await calendarRows(),day=calendar.find(row=>row.schedule_date===batch.cookDate);
    if(!day)throw fail('The calendar day changed. Reload before editing.',409);
    const payload=parseCalendar(day.tasks), owners=batches(payload);
    if(calendarRevision!==await readChecklistRevision(batch.cookDate))throw fail('The checklist changed. Reload before editing.',409);
    const owner=owners.find(row=>batch.permanent?row.batch.batch_id===id:row.type===batch.brand&&row.index===batch.number-1);
    if(!owner)throw fail('Reload the calendar batch.',409);
    const checklistConfirmations=batch.permanent?await confirmations.history(id):[];
    const latest=new Map(),names=new Map((await allSql('SELECT id,name FROM employee_choices')).map(row=>[row.id,row.name]));
    for(const receipt of checklistConfirmations)for(const task of receipt.tasks)if(!task.identityOnly)latest.set(task.id,{receipt,task});
    const rows=(batch.legacyAssignmentsArchived?[]:standardProcesses.PROCESSES).map(process=>{
      const linked=batch.requirements.find(row=>row.review?.checklistKey===process.key);
      return {...linked,id:linked?.id||'milestone:'+process.key,name:process.name,phase:linked?.phase??process.phase,processKey:process.key,
        measurementScope:linked?.measurementScope||'legacy:'+process.key,status:owner.batch.checklist?.[process.key]?'completed':'ready'};
    });
    const taskCounts=new Map();
    for(const day of calendar)for(const {task} of generatedTasks(parseCalendar(day.tasks)))if(task.batch_task_id)taskCounts.set(task.batch_task_id,(taskCounts.get(task.batch_task_id)||0)+1);
    for(const {task,field,index} of generatedTasks(payload)){
      if(resolveParent(task,owners)?.key!==owner.key||legacyArchive.fullyArchived(task,batch.cookDate))continue;
      if(task.batch_task_id&&(!uuid(task.batch_task_id)||taskCounts.get(task.batch_task_id)!==1))throw fail('Generated task identity is conflicting. Review the calendar before editing.',409);
      rows.push({id:task.batch_task_id||'generated:'+field+':'+index,name:task.text||'Manufacturing task',
        measurementScope:'legacy-generated',status:task.completedDates?.length?'completed':'ready',
        generated:{field,index,text:task.text,taskId:task.batch_task_id||null,previousCompletedDates:task.completedDates||[]}});
    }
    for(const req of batch.requirements)if(!rows.some(row=>row.id===req.id)&&!['cancelled','not_applicable','closed'].includes(req.status))rows.push(req);
    for(const row of rows){
      const prior=latest.get(row.id);
      if(prior&&row.status==='completed'&&prior.task.completed!==false&&!prior.task.identityOnly)row.completion={completedAt:prior.receipt.recordedAt,employeeId:prior.receipt.employeeId,employeeName:names.get(prior.receipt.employeeId),reviewer:prior.receipt.reviewer};
    }
    const detail=batch.permanent?await details(id):{batch,actual:null,output:null,progress:{requirements:[]}};
    let legacyOutputAllowed=false;
    if(batch.permanent&&!detail.output){
      try{detail.output=await evidence.output(id);}
      catch(error){legacyOutputAllowed=error.status===404;if(!legacyOutputAllowed)detail.evidenceWarning='Production output is temporarily unavailable.';}
    }
    if(batch.permanent&&!detail.actual&&detail.output?.batch?.item_id)detail.actual=await labor.batchActual(id,detail.output.batch.item_id).catch(()=>null);
    const legacyOutput=checklistConfirmations.filter(receipt=>receipt.legacyOutput).at(-1)?.legacyOutput??null;
    const matchingProducts=batch.itemId?[]:await allSql("SELECT id FROM items WHERE name=? COLLATE NOCASE",[batch.name]);
    const model={...detail,batch:{...batch,itemId:batch.itemId??detail.output?.batch?.item_id??(matchingProducts.length===1?matchingProducts[0].id:null),requirements:rows},calendarRevision,checklistConfirmations,legacyOutput,legacyOutputAllowed,
      legacyLocator:batch.permanent?null:{batchType:owner.type,batchIndex:owner.index,item:owner.name}};
    model.laborAllocation=await laborAllocation.model(model);
    if(!model.actual&&model.batch.itemId&&batch.permanent)model.actual=await labor.batchActual(batch.id,model.batch.itemId);
    return model;
  }

  async function reconcileCompletion(id,body){
    const pending=(reconciliationQueues.get(id)||Promise.resolve()).then(()=>reconcileCompletionOnce(id,body));
    const settled=pending.catch(()=>{});reconciliationQueues.set(id,settled);
    try{return await pending;}finally{if(reconciliationQueues.get(id)===settled)reconciliationQueues.delete(id);}
  }
  async function reconcileCompletionOnce(id,body) {
    if(!uuid(body.requestId)||!Array.isArray(body.entries))throw fail('Choose checklist entries.');
    const hasLabor=body.entries.some(entry=>entry.hours!=null||entry.mode==='clear');
    if(hasLabor&&(!text(body.reviewer,200)||body.measurementBasis!=='person-hours'))throw fail('Confirm person-hours and enter the reviewing administrator.');
    const key=digest([id,body]);
    const replay=await confirmations.get(body.requestId);
    if(replay){if(replay.digest!==key)throw fail('Request ID already used.',409);return administrativeCompletion(replay.batchId);}
    const detail=await administrativeCompletion(id),batch=detail.batch;
    if(batch.legacyAssignmentsArchived)throw fail('Archived legacy assignments are retained as history.',409);
    const revision=await readChecklistRevision(batch.cookDate);
    if(batch.duplicate||batch.missingCalendar||revision!==body.calendarRevision||detail.calendarRevision!==revision){
      const committed=await confirmations.get(body.requestId);
      if(committed?.digest===key&&committed.batchId===id)return details(id);
      throw fail('Reload the current batch before editing.',409);
    }
    if(batch.permanent)await rescheduleGuard(id);
    const sessions=await allSql('SELECT * FROM production_labor_effective_sessions WHERE batch_id=? ORDER BY id',[id]);
    const sessionFingerprint=digest(sessions);
    const current=new Map();
    for(const receipt of detail.checklistConfirmations)for(const entry of receipt.laborEntries||[])current.set(entry.id,entry);
    const tasks=[],laborEntries=[],seen=new Set();
    for(const entry of body.entries){
      const line=batch.requirements.find(row=>row.id===entry.id);
      if(!line||['cancelled','closed','not_applicable'].includes(line.status)||seen.has(entry.id)||typeof entry.completed!=='boolean')throw fail('Choose distinct applicable processes.');
      seen.add(entry.id);
      if(entry.completed&&line.status!=='completed'&&line.processKey==='finalCountEnteredMetrc'&&body.metrcConfirmed!==true)throw fail('Explicitly confirm Final Count in METRC.');
      if(entry.completed!==(line.status==='completed')){
        tasks.push({id:line.id,name:line.name,scope:line.measurementScope,checklistKey:line.processKey||line.review?.checklistKey,generated:line.generated,completed:entry.completed,direct:true});
      }
      const prior=current.get(line.id);
      if(entry.mode==='clear'){
        if(!prior||!text(body.reason,1000)||entry.hours!=null)throw fail('To mark a prior measurement unknown, leave hours blank and enter a correction reason.');
        laborEntries.push({id:line.id,scope:line.measurementScope,mode:'clear',seconds:null,reviewer:text(body.reviewer,200),reason:text(body.reason,1000),sessionFingerprint,basis:'person-hours'});
        continue;
      }
      if(entry.hours==null)continue;
      if(typeof entry.hours!=='number'||!Number.isFinite(entry.hours)||entry.hours<0||!['total','additional','correction'].includes(entry.mode))throw fail('Enter valid combined person-hours.');
      if((prior||entry.hours===0||entry.mode==='correction')&&!text(body.reason,1000))throw fail('Enter a reason for corrections or explicit zero.');
      if(entry.mode==='correction'&&!prior)throw fail('There is no prior administrative entry to correct.');
      const observed=detail.progress.requirements.find(row=>row.id===line.id);
      const allocated=detail.laborAllocation?.rows.find(row=>row.id===line.id);
      const attributed=allocated?(allocated.directMs+allocated.allocatedMs)/1000:observed?.attributedSeconds??observed?.phaseSeconds??null;
      const baseline=prior&&prior.scope===line.measurementScope&&prior.sessionFingerprint===sessionFingerprint?prior.seconds:!prior?attributed:null;
      if(entry.mode==='additional'&&baseline==null)throw fail('Confirm an inclusive total before adding unrecorded labor.');
      const seconds=entry.hours*3600+(entry.mode==='additional'?baseline:0);
      if(attributed!=null&&seconds<attributed)throw fail('The inclusive labor total cannot be below reliably attributed employee session labor.');
      laborEntries.push({id:line.id,scope:line.measurementScope,mode:entry.mode,seconds,reviewer:text(body.reviewer,200),reason:text(body.reason,1000),sessionFingerprint,basis:'person-hours'});
    }
    const changes=new Map(tasks.map(task=>[task.id,task.completed]));
    for(const task of tasks.filter(task=>task.completed)){
      const line=batch.requirements.find(row=>row.id===task.id);
      for(const dependency of line.review?.dependencies||[]){
        const previous=batch.requirements.find(row=>row.id===dependency.id);
        if(!previous||changes.get(previous.id)===false||(previous.status!=='completed'&&changes.get(previous.id)!==true))throw fail('Complete the prerequisite process first.');
        if(dependency.waitHours>0&&(!previous.completion?.completedAt||Date.parse(previous.completion.completedAt)+dependency.waitHours*3600000>clock().getTime())&&body.confirmedHistoricalWaits!==true)throw fail('Confirm that the required historical waiting period actually elapsed.');
      }
    }
    let legacyOutput=null;
    if(body.legacyOutput!=null){
      if(batch.processPlan||!batch.permanent||(!detail.legacyOutputAllowed&&!detail.legacyOutput))throw fail('Use the normal production output record for this batch.');
      const value=body.legacyOutput,unit=basis({unit:value.unit,confirmed:true});
      if(!unit.confirmed||typeof value.quantity!=='number'||!Number.isFinite(value.quantity)||value.quantity<0||value.quantity>1e12||!text(body.reason,1000))throw fail('Enter a confirmed actual quantity, measurement unit and review reason.');
      legacyOutput={quantity:value.quantity,unit:unit.unit,reason:text(body.reason,1000),previous:detail.legacyOutput?{quantity:detail.legacyOutput.quantity,unit:detail.legacyOutput.unit}:null};
    }
    if(!tasks.length&&!laborEntries.length&&!legacyOutput&&!(body.initialize===true&&!batch.permanent))throw fail('Choose a completion or labor adjustment.');
    const batchId=batch.permanent?id:randomUUID();
    for(const task of tasks)if(task.generated&&!task.generated.taskId){
      const oldId=task.id;task.id=randomUUID();task.generated.taskId=task.id;
      for(const entry of laborEntries)if(entry.id===oldId)entry.id=task.id;
    }
    // A labor-only correction also establishes the exact generated task identity.
    for(const entry of laborEntries){
      const line=batch.requirements.find(row=>row.id===entry.id);
      if(line?.generated&&!line.generated.taskId){entry.id=randomUUID();tasks.push({id:entry.id,name:line.name,scope:line.measurementScope,generated:{...line.generated,taskId:entry.id},completed:line.status==='completed',identityOnly:true});}
    }
    if(!batch.permanent)for(const line of batch.requirements.filter(row=>row.generated)){
      if(tasks.some(task=>task.generated?.field===line.generated.field&&task.generated?.index===line.generated.index))continue;
      const taskId=line.generated.taskId||randomUUID();
      tasks.push({id:taskId,name:line.name,scope:line.measurementScope,generated:{...line.generated,taskId},completed:line.status==='completed',identityOnly:true});
    }
    try{
      await saveConfirmation({operationId:body.requestId,digest:key,batchId,cookDate:batch.cookDate,legacyLocator:detail.legacyLocator,legacy:!batch.processPlan,confirmedHistoricalWaits:body.confirmedHistoricalWaits===true,profileVersionId:batch.profileVersionId,snapshotId:batch.snapshotId,employeeId:null,actor:'administrator',reviewer:text(body.reviewer,200)||'Administrator',reason:text(body.reason,1000)||'Administrative checklist update',recordedAt:clock().toISOString(),tasks,laborEntries,...(legacyOutput?{legacyOutput}:{})},revision);
    }catch(error){
      const committed=await confirmations.get(body.requestId).catch(()=>null);
      if(committed?.digest!==key||committed.batchId!==batchId)throw error;
    }
    return administrativeCompletion(batchId);
  }

  async function saveEmployeeProgress(id,body,admin=false) {
    if((body.markAll===true&&(!admin||body.progress!==100||body.reopen))||!uuid(body.requestId)||!Number.isSafeInteger(body.employeeId)||body.employeeId<1||
        ![0,25,50,75,100].includes(body.progress))throw fail('Select an employee and a progress milestone.');
    if(!await getSql('SELECT id FROM employee_choices WHERE id=? AND active=1',[body.employeeId]))throw fail('Select an active employee.');
    const key=digest([id,admin?'administrator':'employee',body]);
    if(confirmations && body.progress===100 && !body.reopen) return confirmSequence(id,body,key,admin);
    const replay=await getSql('SELECT * FROM production_work_reviews WHERE request_id=?',[body.requestId]);
    if(replay) {
      if(replay.digest!==key)throw fail('This request ID has already been used.',409);
      return employeeProgress(id);
    }
    const batch=await findBatch(id), line=batch.requirements.find(row=>row.id===body.requirementId);
    if(batch.duplicate||batch.missingCalendar||batch.forecastStatus==='stale'||terminal.has(batch.review?.status)||!line?.measurementScope)
      throw fail('This batch or requirement needs administrative review.',409);
    const previous=line.review;
    if(previous?.measurementScope&&previous.measurementScope!==line.measurementScope)throw fail('This requirement changed. Ask an administrator to reconcile its progress.',409);
    if(previous?.checklistKey && (body.progress===100 || body.reopen===true)) {
      if(!setChecklist||body.revision!==(previous.revision||0)||batch.closed&&body.reopen!==true||
          body.reopen===true&&line.completion?.source!=='reviewed checklist link' ||
          terminal.has(previous.status))throw fail('Reload the current checklist relationship before editing.',409);
      await rescheduleGuard(id);
      const saved=await setChecklist(batch,previous.checklistKey,body.reopen!==true,body.employeeId,body.requestId,body.calendarRevision);
      return {...await employeeProgress(id),checklistEvidencePending:saved.checklistEvidencePending===true};
    }
    if(batch.closed||terminal.has(line.status)||body.reopen===true)throw fail('An administrator must review reopening this requirement.',409);
    await withTransaction(async tx=>{
      const prior=await getSql('SELECT * FROM production_work_reviews WHERE request_id=?',[body.requestId],tx);
      if(prior) {
        if(prior.digest!==key)throw fail('This request ID has already been used.',409);
        return;
      }
      await rescheduleGuard(id,tx);
      const current=reviewedMap(await reviews(id,tx)).get(line.id);
      const revision=current?.revision??0;
      if(body.revision!==revision)throw fail('This progress changed. Reload before saving.',409);
      const now=clock().toISOString();
      const status=body.progress===100?'completed':body.progress===0?'not_started':'partial';
      const value={...current,status,reason:'Employee production progress',name:line.name,phase:line.phase,
        progress:body.progress,progressSource:'employee_report',measurementScope:line.measurementScope,
        employeeId:body.employeeId,completedAt:status==='completed'?now:null,
        batchMetadata:{name:batch.name,cookDate:batch.cookDate,brand:batch.brand,quantity:batch.quantity}};
      await runSql('INSERT INTO production_work_reviews VALUES (?,?,?,?,?,?,?,?)',
        [randomUUID(),id,line.id,revision+1,body.requestId,key,now,JSON.stringify(value)],tx);
    });
    return employeeProgress(id);
  }

  async function dailyWork() {
    const today=facilityDay();
    const rows=(await catalog()).filter(batch=>!batch.missingCalendar&&!batch.duplicate&&!batch.historical&&
      (batch.cookDate<=today||workState.dueWork(batch,today).length||batch.requirements.some(req=>req.allocations.some(row=>row.work_date===today))));
    const summaries=await progressSummaries(rows.filter(batch=>!batch.closed));
    return {today,batches:rows.map(batch=>{
      const required=batch.requirements.filter(req=>req.designation==='required'&&
        !['not_applicable','cancelled'].includes(req.status));
      const due=new Set(workState.dueWork(batch,today));
      const assigned=batch.requirements.filter(req=>due.has(req.id));
      const next=required.find(workState.outstanding);
      return {id:batch.id,priority:batch.priority,reviewPriority:batch.review?.priority??null,closed:batch.closed,started:workState.started(batch,summaries.get(batch.id)),
        modern:batch.requirements.some(req=>req.measurementScope)&&batch.forecastStatus!=='stale',
        coveredTaskIds:[...new Set(batch.requirements.flatMap(req=>req.allocations.map(row=>row.legacy_task_id).filter(Boolean)))],
        oldestWork:required.filter(workState.outstanding).flatMap(req=>req.allocations.map(row=>row.work_date)).sort()[0]||batch.cookDate,
        assigned:assigned.map(req=>req.name),complete:required.filter(req=>req.status==='completed').length,
        total:required.length,next:next?.name??null};
    })};
  }

  async function calendarWork(query) {
    const from=date(query.from,false),to=date(query.to,false);
    if(to<from||Date.parse(to)-Date.parse(from)>42*86400000)throw fail('Choose up to six weeks.');
    const [all,calendar]=await Promise.all([catalog(),calendarRows()]);
    const raw=new Map(calendar.flatMap(row=>generatedTasks(parseCalendar(row.tasks)).map(({task})=>
      [task.batch_task_id,{task,sourceDate:row.schedule_date}])));
    const legacy=require('./production-capacity').legacyAllocations(calendar,parseCalendar,from,to,()=>null)
      .filter(line=>!line.processCompleted&&line.generated&&line.hours>0&&uuid(line.taskId)&&uuid(line.batchId)&&
        raw.has(line.taskId)&&!raw.get(line.taskId).task.completedDates?.length);
    const legacyBatches=new Set(legacy.map(line=>line.batchId));
    const rows=all.filter(batch=>!batch.closed&&!batch.legacyAssignmentsArchived&&!batch.missingCalendar&&!batch.duplicate&&
      (legacyBatches.has(batch.id)||batch.requirements.some(req=>workState.outstanding(req)&&
        req.allocations.some(row=>row.work_date>=from&&row.work_date<=to))));
    const summary=await progressSummaries(rows);
    const active=rows.filter(batch=>workState.started(batch,summary.get(batch.id)));
    const activeById=new Map(active.map(batch=>[batch.id,batch]));
    const covered=new Set(active.flatMap(batch=>batch.requirements.flatMap(req=>req.allocations.map(row=>row.legacy_task_id).filter(Boolean))));
    const allocations=active.flatMap(batch=>batch.requirements.filter(workState.outstanding).flatMap(req=>req.allocations
      .filter(row=>row.work_date>=from&&row.work_date<=to)
      .map(row=>({batchId:batch.id,requirementId:req.id,allocationId:row.allocation_id,
        date:row.work_date,product:batch.name,requirement:req.name,number:batch.number,cookDate:batch.cookDate}))));
    const legacyTasks=legacy.filter(line=>activeById.has(line.batchId)&&!covered.has(line.taskId)).map(line=>{
      const batch=activeById.get(line.batchId);
      return {id:line.taskId,date:line.date,sourceDate:raw.get(line.taskId).sourceDate,
        product:batch.name,number:batch.number,name:line.name,unresolved:line.unresolved};
    });
    return {allocations,legacyTasks};
  }

  async function schedule(rawDate,employeeId=null,employee=false) {
    const day=date(rawDate,false);
    const [rows,people]=await Promise.all([catalog(),allSql('SELECT id,name FROM employee_choices')]);
    const names=new Map(people.map(person=>[person.id,person.name]));
    const published=[];
    for(const batch of rows) for(const req of batch.requirements) for(const allocation of req.allocations) {
      if(allocation.work_date!==day || (employee && allocation.employee_id!=null && allocation.employee_id!==employeeId)) continue;
      published.push({id:allocation.allocation_id,batchId:batch.id,itemId:batch.itemId,product:batch.name,cookDate:batch.cookDate,workDate:day,
        requirementId:req.id,requirement:req.name,phase:req.phase,status:req.status,hours:allocation.minutes/60,
        quantity:batch.quantity,batchNumber:batch.number,
        sharedWithOtherDates:req.allocations.some(row=>row.work_date!==day),
        employee:names.get(allocation.employee_id) || (allocation.employee_id?'Unresolved employee':null),
        warning:!employee && (req.needsReconciliation||batch.forecastStatus==='stale')?'Forecast reconciliation required':null});
    }
    const selected=new Set(published.map(row=>row.batchId));
    const summary=await progressSummaries(rows.filter(row=>selected.has(row.id)));
    return published.map(row=>{
      const model=summary.get(row.batchId);
      const step=model?.requirements.find(record=>record.id===row.requirementId);
      return {...row,cookDate:model?.schedule.pending?null:row.cookDate,overdue:step?.overdue??false,planning:!model?null:{
        cookDate:model.schedule.cookDate,originalCookDate:model.schedule.originalCookDate,pending:model.schedule.pending,
        finalizedSeconds:model.expected.actualSeconds,expectedFraction:model.expected.laborFraction,
        confirmed:model.confirmed,
        remainingSeconds:step?.remaining.uncertain?null:step?.remaining.seconds??null,
        warning:step?.remaining.uncertain||!model.currentForecast||model.scopeChanges?'Some forecast or progress information needs review.':null}};
    });
  }
  async function todayWorklist(){
    const today=facilityDay();
    const rows=(await catalog()).flatMap(batch=>{
      const due=workState.dueWork(batch,today);
      return due.length?[{...batch,due}]:[];
    });
    return {date:today,rows:rows.sort((a,b)=>a.priority-b.priority||a.cookDate.localeCompare(b.cookDate)||a.name.localeCompare(b.name))};
  }
  async function operationsSummary(today) {
    const rows = await catalog();
    const scheduledIds=new Set(workState.calendarCards(rows,today,today).map(card=>card.batchId));
    const cooks=rows.filter(row=>!row.legacyAssignmentsArchived&&scheduledIds.has(row.id));
    const todayPreview = cooks.slice(0, 8);
    const progress = await progressSummaries(todayPreview);
    const earlier = rows.filter(row => row.cookDate < today && !row.closed);
    const outstanding = earlier.filter(row => !row.historical);
    const withOpenWork = outstanding.filter(row => row.requirements.some(req => !terminal.has(req.status)));
    const openRequirements = withOpenWork.flatMap(row => row.requirements.filter(req => !terminal.has(req.status)));
    return {
      scheduledCount: cooks.length,
      cooks: todayPreview.map(row => {
        const model = progress.get(row.id);
        return { id: row.permanent && !row.duplicate ? row.id : null, name: row.name, brand: row.brand,
          number: row.number, quantity: row.quantity, basis: row.basis, status: model?.classification ?? row.status,
          forecast:row.processPlan?row.forecastStatus:'transition required', confirmed: model?.confirmed ?? null,
          expectedFraction:row.processPlan?model?.expected.laborFraction??null:null,
          warning: row.duplicate ? row.warnings.at(-1) : !row.permanent ? 'Permanent batch identity unavailable.' : null };
      }),
      outstanding: {
        confirmedBatches: withOpenWork.length,
        examples: withOpenWork.sort((a, b) => a.cookDate.localeCompare(b.cookDate)).slice(0, 5)
          .map(row => ({ id: row.id, name: row.name, date: row.cookDate, forecast: row.forecastStatus })),
        historicalUncertain: earlier.filter(row => row.historical).length,
        unresolvedBatches: outstanding.filter(row => !row.requirements.some(req => !terminal.has(req.status))).length,
        overdue: openRequirements.filter(req => req.overdue).length,
        withUnscheduledWork:outstanding.filter(row=>row.processPlan).flatMap(row=>row.requirements).filter(req=>!terminal.has(req.status)&&req.unallocated>0).length,
        forecastIssues:outstanding.filter(row=>!row.processPlan||row.forecastStatus!=='complete').length
      }
    };
  }

  async function overview(rawFrom,rawTo) {
    const from=date(rawFrom,false),to=date(rawTo,false);
    if(Date.parse(to)-Date.parse(from)>42*86400000 || from>to) throw fail('Choose up to six weeks.');
    const [rows,people]=await Promise.all([catalog(),allSql('SELECT id,name FROM employee_choices')]);
    const names=new Map(people.map(person=>[person.id,person.name]));
    const active=rows.filter(row=>!row.closed && !row.historical);
    const older=active.filter(row=>row.cookDate<from);
    const requirements=active.flatMap(row=>row.requirements.filter(req=>!terminal.has(req.status)));
    const known=older.filter(row=>row.processPlan).flatMap(row=>row.requirements.filter(req=>!terminal.has(req.status))).map(req=>req.unallocated).filter(value=>value!=null);
    const days={};
    for(const batch of rows) for(const req of batch.requirements) for(const allocation of req.allocations) {
      if(allocation.work_date<from||allocation.work_date>to) continue;
      if(!days[allocation.work_date]) days[allocation.work_date]=[];
      days[allocation.work_date].push({batchId:batch.id,product:batch.name,cookDate:batch.cookDate,name:req.name,
        status:batch.closed?'closed':req.status,hours:allocation.minutes/60,
        employee:names.get(allocation.employee_id) || (allocation.employee_id?'Unresolved employee':'Open labor'),
        warning:req.needsReconciliation || batch.forecastStatus==='stale'});
    }
    return {olderBatches:older.length,olderUnallocated:known.length?known.reduce((a,b)=>a+b,0):null,
      overdue:requirements.filter(req=>req.overdue).length,partial:requirements.filter(req=>req.status==='partial').length,
      unknown:active.filter(row=>!row.processPlan||row.forecastStatus!=='complete').length,days};
  }

  async function readinessBatches(){
    const [rows,policy,snapshots]=await Promise.all([catalog(),readinessPolicy(),allSql(`SELECT batch_id,snapshot_json FROM production_forecast_snapshots s WHERE revision=(SELECT MIN(revision) FROM production_forecast_snapshots r WHERE r.batch_id=s.batch_id)`)]);
    const original=new Map(snapshots.map(row=>[row.batch_id,JSON.parse(row.snapshot_json).batch?.date]));
    const history=await scheduleHistory(rows.filter(row=>row.permanent).map(row=>row.id));
    return rows.map(batch=>({...batch,originalCookDate:require('./production-readiness-policy').originalProductionDate(batch,history.get(batch.id)||[],original.get(batch.id))})).filter(batch=>batch.originalCookDate>=policy.cutoff);
  }
  async function incompleteDataBatches(suppliedBatches){
    const results=[];
    for(const batch of suppliedBatches||await readinessBatches()){
      if(batch.legacyAssignmentsArchived)continue;
      if(!batch.processPlan){
        if(!batch.checklist.total||batch.checklist.checked!==batch.checklist.total||(batch.legacyManaged&&!batch.legacyDone))continue;
        let reason='legacy_scope_requires_review';
        const allocation=batch.permanent?(await administrativeCompletion(batch.id)).laborAllocation:null;
        if(batch.permanent&&batch.snapshotId&&batch.itemId){
          const detail=await details(batch.id,{skipPreview:true});
          const snapshot=detail.history[0],scope=require('./production-average-measurements').batchMeasurementScope(snapshot);
          if(['IL','NY'].includes(location)&&scope&&detail.output?.basis&&Number(batch.quantity)>0){
            const result=await completedAverages({location,identity:{
              productKey:'local-product-'+batch.itemId,taskKey:null,processScope:scope,basis:'per-batch',unit:detail.output.basis,batchSize:{quantity:Number(batch.quantity),unit:detail.output.basis}},
              localItemId:batch.itemId,localScope:scope,batchIds:[batch.id]});
            if(result.rate&&!(allocation?.remainingMs>0))continue;
            reason=result.excluded[0]||reason;
          }
        }
        results.push({id:batch.id,itemId:batch.itemId,name:batch.name,date:batch.cookDate,quantity:batch.quantity,legacy:true,eligible:false,reasons:[reason,...(allocation?.remainingMs>0?['unassigned_recorded_labor']:[])],unassignedHours:allocation?allocation.remainingMs/3600000:null,measurements:[]});
        continue;
      }
      if(!batch.permanent||!batch.requirements.filter(row=>row.processKey).every(row=>row.status==='completed'))continue;
      if(batch.planningEstimate?.full?.valid)continue;
      const detail=await details(batch.id,{skipPreview:true});
      if(detail.progress.classification!=='completed')continue;
      const eligibility=detail.measurementEligibility;
      if(!eligibility.eligible)results.push({id:batch.id,itemId:batch.itemId,name:batch.name,date:detail.progress.confirmed?.completedAt||batch.cookDate,quantity:batch.quantity,remaining:detail.progress.remaining,unassignedHours:detail.laborAllocation?.remainingMs/3600000,...eligibility});
    }
    return results;
  }

  function register(app) {
    const wrap=(admin,handler)=>async(req,res)=>{
      if(admin && !requireAdmin(req,res)) return;
      res.set('Cache-Control','no-store');
      try{res.json(await handler(req));}
      catch(error){
        if(!error.status) console.error('Outstanding production:',error.message);
        res.status(error.status||500).json({message:error.status?error.message:'Outstanding production could not be loaded or saved.'});
      }
    };
    const root='/admin/outstanding-production';
    app.get(root,wrap(true,req=>board(req.query)));
    app.get(root+'/workload',wrap(true,req=>workload(req.query)));
    app.get('/admin/incomplete-data-batches',wrap(true,()=>incompleteDataBatches()));
    app.get('/admin/production-performance',wrap(true,req=>performance(req.query)));
    app.get('/admin/production-performance/requirements',wrap(true,req=>requirementPerformance(req.query)));
    app.get('/admin/production-performance/planning',wrap(true,req=>planning(req.query.from,req.query.to)));
    app.get(root+'/overview',wrap(true,req=>overview(req.query.from,req.query.to)));
    app.get(root+'/calendar-work',wrap(true,req=>calendarWork(req.query)));
    app.get(root+'/calendar-cards',wrap(true,async req=>{
      const from=date(req.query.from,false),to=date(req.query.to,false);
      if(to<from||Date.parse(to)-Date.parse(from)>42*86400000)throw fail('Choose up to six weeks.');
      const models=await catalog();
      const owner=req.query.ownerBatchId;
      return {cards:workState.calendarCards(owner?models.filter(batch=>batch.id===owner):models,from,to,{includeOwner:Boolean(owner)})};
    }));
    app.get(root+'/schedule',wrap(true,req=>schedule(req.query.date)));
    app.get(root+'/today',wrap(true,todayWorklist));
    app.get(root+'/batches/:id',wrap(true,async req=>{
      const data=await details(req.params.id);
      const future=(await capacity.allocationRows()).filter(row=>row.batch_id===req.params.id && row.work_date>=centralDay(clock()));
      const selections={};
      for(const id of [batchKey,...data.batch.requirements.map(req=>req.id)]) {
        const set=future.filter(row=>id===batchKey || row.requirement_id===id);
        selections[id]={count:set.length,token:digest(set.map(row=>[row.allocation_id,row.revision]).sort())};
      }
      return {...data,future:selections};
    }));
    app.get(root+'/batches/:id/admin-completion',wrap(true,req=>administrativeCompletion(req.params.id)));
    app.post(root+'/batches/:id/labor-allocation',wrap(true,async req=>{const detail=await administrativeCompletion(req.params.id);await rescheduleGuard(req.params.id);await laborAllocation.save(detail,req.body||{});return administrativeCompletion(req.params.id);}));
    app.post(root+'/batches/:id/reconcile-completion',wrap(true,req=>reconcileCompletion(req.params.id,req.body||{})));
    app.post(root+'/batches/:id/review',wrap(true,req=>saveReview(req.params.id,req.body || {})));
    async function newStandardAllocation(body){
      if(!body.allocationId&&!body.cancelled&&!(await findBatch(body.batchId)).processPlan?.profileVersionId)
        throw fail('Review a standardized batch profile before creating new forecast allocations.',409);
    }
    app.post(root+'/allocations/preview',wrap(true,async req=>{const body=req.body||{};await newStandardAllocation(body);return allocationPreview(body);}));
    app.post(root+'/allocations',wrap(true,async req=>{const body=req.body||{};await newStandardAllocation(body);return saveAllocation(body); }));
    if(confirmations) app.get('/admin/checklist-audit-status',wrap(true,()=>confirmations.status()));
    app.get('/admin/production-progress/:id',wrap(true,req=>employeeProgress(req.params.id,true)));
    app.post('/admin/production-progress/:id',wrap(true,req=>saveEmployeeProgress(req.params.id,req.body||{},true)));
    app.get('/production-progress/:id',wrap(false,req=>employeeProgress(req.params.id)));
    app.post('/production-progress/:id',wrap(false,req=>saveEmployeeProgress(req.params.id,req.body||{})));
    app.get('/production-daily-work',wrap(false,dailyWork));
    app.get('/production-scheduled-work',wrap(false,req=>{
      const employee=Number(req.query.employee);
      if(req.query.employee && (!Number.isSafeInteger(employee)||employee<1)) throw fail('Choose an employee.');
      return schedule(req.query.date,employee || null,true);
    }));
  }
  const completedAverages = require('./production-average-measurements').createCompletedBatchAverages({
    allSql,outstanding:{details:id=>details(id,{skipPreview:true})},evidence,clock
  });
  async function localMeasured(record,identity,location,cache={}){
    if(!record.requirement?.processKey)return null;
    cache.catalog ||= catalog();
    const matches=(await cache.catalog).filter(batch=>batch.processPlan&&batch.itemId===record.itemId&&batch.profileVersionId===record.profileId&&!batch.duplicate&&!batch.missingCalendar&&batch.requirements.filter(row=>row.processKey).every(row=>row.status==='completed'));
    if(!matches.length)return null;
    const scope=require('./production-average-measurements').standardizedMeasurementScope(matches[0].processPlan,record.descriptor.contract.batchSize.unit);
    cache.details ||= new Map();
    const calculate=require('./production-average-measurements').createCompletedBatchAverages({
      allSql,evidence,clock,outstanding:{details:id=>{
        if(!cache.details.has(id))cache.details.set(id,details(id,{skipPreview:true}));
        return cache.details.get(id);
      }}
    });
    const result=await calculate({location,identity,localItemId:record.itemId,localScope:scope,requirementId:record.localId,batchIds:matches.map(batch=>batch.id)});
    return result.rate;
  }
  return {initialize,register,board,workload,details,findBatch,readinessBatches,rescheduleReviewVersion,saveReview,guard,allocationPreview,schedule,overview,operationsSummary,performance,planning,observeChecklist,employeeProgress,saveEmployeeProgress,completedAverages,localMeasured,incompleteDataBatches,standardizedBatches:async(itemId,profileId)=>(await catalog()).filter(batch=>batch.processPlan&&batch.itemId===itemId&&batch.profileVersionId===profileId&&!batch.duplicate&&!batch.missingCalendar)};
};
module.exports.measures=measures;
