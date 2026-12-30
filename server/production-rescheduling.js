const { createHash } = require('node:crypto');
const { uuid,batches,generatedTasks } = require('./production-identity');
const { date,fail,text } = require('./production-requirement-config');
const { addDay,weekday } = require('./production-availability');
const { revision } = require('./calendar-store');
const { centralDay,centralMidnight } = require('./production-labor');

const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const terminal=new Set(['completed','closed','cancelled','not_applicable']);

function translatedDate(source,target,work,operating) {
  if(work===source)return target;
  if(!operating.size)return null;
  const direction=work>source?1:-1;
  let distance=0;
  for(let cursor=source;cursor!==work;) {
    cursor=addDay(cursor,direction);
    if(operating.has(weekday(cursor)))distance++;
  }
  let result=target;
  while(distance) {
    result=addDay(result,direction);
    if(operating.has(weekday(result)))distance--;
  }
  return result;
}

module.exports=function createRescheduling({allSql,getSql,runSql,withTransaction,calendarDb,primaryDb,split,parseCalendar,
  capacity,outstanding,labor,requireAdmin,onScheduleChange,clock=()=>new Date()}) {
  const sql='SELECT schedule_date,tasks FROM schedule_days WHERE schedule_date=?';
  async function initialize() {
    await runSql(`CREATE TABLE IF NOT EXISTS production_reschedules (
      id TEXT PRIMARY KEY,batch_id TEXT NOT NULL,digest TEXT NOT NULL,status TEXT NOT NULL,
      payload TEXT NOT NULL,result TEXT,recorded_at TEXT NOT NULL)`);
    await runSql("CREATE UNIQUE INDEX IF NOT EXISTS production_reschedule_pending ON production_reschedules(batch_id) WHERE status='pending'");
    await runSql('CREATE INDEX IF NOT EXISTS production_reschedule_history ON production_reschedules(batch_id,recorded_at)');
    await runSql('CREATE TABLE IF NOT EXISTS production_calendar_move_receipts (id TEXT PRIMARY KEY, rows_json TEXT NOT NULL)',[],calendarDb);
  }

  async function pendingGuard(id,tx) {
    if(id && await getSql("SELECT id FROM production_reschedules WHERE batch_id=? AND status='pending'",[id],tx)) {
      throw fail('A cook reschedule is pending. Finish or reconcile it before editing these allocations.',409);
    }
  }

  // A consolidated card represents work on one date, even when its parent cook is elsewhere.
  async function cardPlan(input) {
    if(!uuid(input.batch_id))throw fail('Choose a permanent production batch.');
    const source=date(input.sourceDate,false),target=date(input.targetDate,false),workDate=date(input.workDate,false);
    if(workDate===target)throw fail('Choose a different work date.');
    const reviewVersion=await outstanding.rescheduleReviewVersion(input.batch_id);
    const [batch,src,dest,active]=await Promise.all([outstanding.findBatch(input.batch_id),
      getSql(sql,[source],calendarDb),getSql(sql,[target],calendarDb),capacity.allocationRows()]);
    if(batch.cookDate!==source||revision(src)!==input.sourceRevision||revision(dest)!==input.targetRevision)throw fail('The calendar changed. Refresh before moving work.',409);
    const state=require('./production-work-state');
    const card=state.calendarCards([batch],workDate,workDate)[0];
    if(!card?.movable)throw fail('This card has no unfinished reschedulable work.',409);
    const moveCook=Boolean(card.moveCook);
    const workChanges=[];
    for(const task of card.tasks)for(const assignment of task.generatedAssignments.filter(row=>!row.completed)){
      if(!uuid(assignment.taskId))throw fail("This legacy task needs a permanent identity before grouped rescheduling.",409);
      const scheduled=batch.scheduledTasks.find(row=>row.taskId===assignment.taskId);
      if(Array.isArray(scheduled.plannedLaborAllocations)){const dated=require('./planned-process-labor').move(scheduled.plannedLaborAllocations,workDate,target);workChanges.push({taskId:assignment.taskId,plannedLaborAllocations:dated});continue;}
      const dates=state.scheduledDays(scheduled,{includeArchived:true}).map(row=>row.date);
      if(dates.includes(target))throw fail('This task already has work on the destination date. Reschedule it individually.',409);
      dates[assignment.dayIndex]=target;
      workChanges.push({taskId:assignment.taskId,scheduleDate:dates[0],...(dates.length>1?{workDates:dates}:{})});
    }
    const selected=new Set(card.tasks.flatMap(task=>task.allocations.filter(row=>!row.completed).map(row=>row.allocationId)));
    const draft=active.filter(row=>row.batch_id===batch.id).map(row=>({row,action:selected.has(row.allocation_id)?'move':'keep',proposed:selected.has(row.allocation_id)?target:null}));
    const actions=draft.filter(row=>row.action==='move');
    const keys=new Set();
    for(const item of draft){
      const key=JSON.stringify([item.row.requirement_id,item.proposed||item.row.work_date,item.row.employee_id]);
      if(keys.has(key)&&draft.some(other=>other.action==='move'&&JSON.stringify([other.row.requirement_id,other.proposed,other.row.employee_id])===key))throw fail('Work already exists for that requirement and employee on the destination. Reschedule individually.',409);
      keys.add(key);
    }
    const plan={kind:'production-card',batchId:batch.id,source,target,workDate,moveCook,workChanges,draft,actions,reviewVersion,
      sourceRevision:input.sourceRevision,targetRevision:input.targetRevision,reviewedOperatingDate:true,needsConfirmation:true,blocked:false};
    return {...plan,token:hash(plan)};
  }

  async function makePlan(input, impact=true) {
    if(input.kind==='production-card')return cardPlan(input);
    if(!uuid(input.batch_id))throw fail('Choose a permanent production batch.');
    const source=date(input.sourceDate,false),target=date(input.targetDate,false);
    if(source===target)throw fail('Choose a different cook date.');
    const option=input.option||'A';
    if(!['A','B','C'].includes(option))throw fail('Choose a rescheduling option.');
    const days=input.operatingDays || [];
    if(!Array.isArray(days)||days.some(day=>!Number.isInteger(day)||day<0||day>6))throw fail('Choose valid operating weekdays.');
    const operating=new Set(days);
    const reviewVersion=await outstanding.rescheduleReviewVersion?.(input.batch_id);
    const [src,dest,batch,active,roster]=await Promise.all([getSql(sql,[source],calendarDb),getSql(sql,[target],calendarDb),
      outstanding.findBatch(input.batch_id),capacity.allocationRows(),allSql('SELECT id,name FROM employee_choices')]);
    const names=new Map(roster.map(row=>[row.id,row.name]));
    if(batch.duplicate || batch.cookDate!==source || revision(src)!==input.sourceRevision || revision(dest)!==input.targetRevision) {
      throw fail('Calendar revisions or the batch date changed. Refresh before rescheduling.',409);
    }
    const actual=batch.itemId?await labor.batchActual(batch.id,batch.itemId):null;
    const own=active.filter(row=>row.batch_id===batch.id);
    const choices=input.changes||{};
    if(typeof choices!=='object'||Array.isArray(choices)||Object.keys(choices).some(id=>!own.some(row=>row.allocation_id===id))) throw fail('Choose current allocations for this batch.');
    const today=centralDay(clock()),warnings=[];
    if((actual?.finalized||0)>0 || (actual?.open||0)>0) warnings.push('Production labor already exists. Actual labor and completion evidence will stay on their recorded dates.');
    if(batch.approvedForecast!=null && actual?.finalized>batch.approvedForecast*3600000) {
      warnings.push('Finalized batch labor already exceeds the approved forecast. Review separately from scheduling delays.');
    }
    const weekend=weekday(target)===0||weekday(target)===6;
    const reviewedOperatingDate=!weekend||operating.has(weekday(target));
    if(!reviewedOperatingDate)warnings.push('Confirm this weekend as an operating day.');
    const requirements=new Map(batch.requirements.map(row=>[row.id,row]));
    const sourcePayload=parseCalendar(src?.tasks);
    const entry=batches(sourcePayload).find(row=>row.batch.batch_id===batch.id);
    if(!entry)throw fail('Batch is no longer on the source date.',409);
    const tasks=generatedTasks(sourcePayload).filter(({task})=>task.batch_id===batch.id);
    const draft=own.map(row=>{
      const req=requirements.get(row.requirement_id);
      const cooking=req?.phase==='Cooking';
      const associated=cooking&&row.work_date===source;
      const locked=batch.closed||terminal.has(req?.status);
      const downstream=!cooking;
      const splitCooking=cooking&&(own.filter(other=>other.requirement_id===row.requirement_id).length>1 || !associated);
      const review= !locked && (splitCooking||!req||req.needsReconciliation||req.status==='partial'||req.status==='in_progress'||
        (actual?.finalized||0)>0||(actual?.open||0)>0||row.work_date<today);
      const change=choices[row.allocation_id];
      if(change && (!['keep','move','unschedule'].includes(change.action) || change.action==='unschedule' && (!downstream||option!=='C') ||
          locked&&change.action!=='keep' || downstream&&option==='B'&&change.action!=='keep' ||
          downstream&&option==='C'&&change.action==='move')) throw fail('Review the allowed actions for each manufacturing allocation.');
      const action=locked?'keep':change?.action || (associated&&!review?'move':downstream&&option==='A'&&!review?'move':'keep');
      const proposed=action==='move' ? (change?.date?date(change.date,false):associated?target:translatedDate(source,target,row.work_date,operating)):null;
      if(associated&&action==='move'&&proposed!==target)throw fail('Associated cooking labor can only move with its cook.');
      if(proposed&&proposed<today&&proposed!==row.work_date)warnings.push('A proposed allocation date has already passed.');
      if(req?.needsReconciliation)warnings.push('Allocation for '+req.name+' still references an earlier forecast.');
      if(req?.excess>0)warnings.push(req.name+' remains above its latest forecast.');
      if(review)warnings.push('Review '+(req?.name||'unmapped requirement')+' on '+row.work_date+' for split work, progress or historical labor.');
      if(action==='move'&&!proposed)warnings.push('Select a work date or a confirmed operating-week pattern.');
      return {row,name:req?.name||'Unmapped requirement',phase:req?.phase||'Unclassified',status:req?.status||'unresolved',
        employeeName:names.get(row.employee_id),downstream,associated,locked,review,acknowledged:change?.reviewed===true,action,proposed};
    });
    const pendingReviews=draft.some(row=>(row.review&&!row.acknowledged)||(row.action==='move'&&!row.proposed));
    const actions=draft.filter(row=>row.action==='unschedule'||row.action==='move'&&row.proposed&&row.proposed!==row.row.work_date);
    const occupied=new Map();
    for(const {row,action,proposed} of draft) {
      if(action==='unschedule')continue;
      const id=JSON.stringify([row.requirement_id,action==='move'?proposed:row.work_date,row.employee_id]);
      const moves=action==='move'&&proposed!==row.work_date;
      if(occupied.has(id)&&(moves||occupied.get(id)))warnings.push('Proposed work includes duplicate requirement, date and employee allocations. Adjust the dates or keep an allocation.');
      occupied.set(id,moves||Boolean(occupied.get(id)));
    }
    const dateChanges={};
    const ambiguousTasks=new Set();
    for(const record of actions) if(record.row.legacy_task_id) {
      const linked=tasks.find(({task})=>task.batch_task_id===record.row.legacy_task_id)?.task;
      if(record.action==='move'&&linked&&!(linked.completedDates||[]).length &&
        (linked.scheduleDate||source)===record.row.work_date) {
        if(ambiguousTasks.has(linked.batch_task_id))continue;
        if(dateChanges[linked.batch_task_id] && dateChanges[linked.batch_task_id]!==record.proposed) {
          delete dateChanges[linked.batch_task_id];
          ambiguousTasks.add(linked.batch_task_id);
          warnings.push('Legacy task resolves to multiple dates; reconcile it independently.');
        } else dateChanges[linked.batch_task_id]=record.proposed;
      } else warnings.push('An associated legacy task keeps its existing schedule. Review legacy reconciliation.');
    }
    if(tasks.some(({task})=>task.generatedTaskPlanned && !dateChanges[task.batch_task_id])) warnings.push('Existing legacy task dates and completion records are retained unless explicitly linked to a moved allocation.');
    const rows=[];
    const projections=actions.map(item=>({...item.row,work_date:item.proposed||item.row.work_date,minutes:item.action==='unschedule'?0:item.row.minutes}));
    if(impact && reviewedOperatingDate && draft.length) {
      const targetPayload=parseCalendar(dest?.tasks);
      require('./move-calendar-batch')(sourcePayload,targetPayload,{batch_id:batch.id,sourceDate:source,targetDate:target,
        reviewedOperatingDate,reviewedTaskDates:dateChanges});
      const calendarProjection=new Map([[source,sourcePayload],[target,targetPayload]].map(([day,payload])=>
        [day,{schedule_date:day,tasks:JSON.stringify(payload)}]));
      const affected=[...new Set([source,target,...actions.flatMap(item=>[item.row.work_date,item.proposed]).filter(Boolean)])].sort();
      if(affected.length>50)throw fail('Review very large reschedules in smaller steps.');
      for(let index=0;index<affected.length;) {
        const start=affected[index];
        const endIndex=affected.findIndex(day=>day>addDay(start,41));
        const nextIndex=endIndex===-1?affected.length:endIndex;
        const end=affected[nextIndex-1];
        const selectedDays=new Set(affected.slice(index,nextIndex));
        index=nextIndex;
        const [before,after]=await Promise.all([capacity.dashboard(start,end),capacity.dashboard(start,end,null,projections,calendarProjection)]);
        for(const next of after.days.filter(row=>selectedDays.has(row.date))) {
        const day=next.date, previous=before.days.find(row=>row.date===day);
        const ids=new Set(actions.filter(row=>row.row.work_date===day||row.proposed===day).map(row=>row.row.employee_id).filter(Boolean));
        const conflicts=next.workers.filter(row=>ids.has(row.id)&&(row.overAllocated||row.net==null)).map(row=>row.name);
        rows.push({day,available:next.available,before:previous.scheduled,after:next.scheduled,
          generatedBefore:previous.generated,generatedAfter:next.generated,shortage:next.capacity.shortage,
          complete:next.capacity.complete,employeeConflicts:conflicts});
        if(next.capacity.shortage>0)warnings.push(day+' has a projected labor shortage.');
        if(!next.capacity.complete)warnings.push(day+' has incomplete availability or demand.');
        if(conflicts.length)warnings.push(day+' requires assignment review: '+conflicts.join(', ')+'.');
        }
      }
    }
    for(const item of actions.filter(row=>row.action==='move')) {
      const req=requirements.get(item.row.requirement_id);
      for(const dependency of req?.review?.dependencies||[]) {
        const prior=requirements.get(dependency.id);
        if(prior?.status!=='completed')warnings.push(item.name+' has an unfinished confirmed prerequisite.');
        else if(dependency.waitHours>0 && (!prior.completion?.completedAt ||
          Date.parse(prior.completion.completedAt)+dependency.waitHours*3600000>Date.parse(centralMidnight(item.proposed)))) {
          warnings.push(item.name+' needs waiting-period review on '+item.proposed+'.');
        }
      }
    }
    const output={batchId:batch.id,source,target,option,reviewedOperatingDate,sourceRevision:input.sourceRevision,targetRevision:input.targetRevision,
      operatingDays:[...operating],reviewVersion,requirements:batch.requirements.map(({id,name,phase,status,progress})=>
        ({id,name,phase,status,progress})),draft,actions,rows,warnings:[...new Set(warnings)],dateChanges,
      needsConfirmation:weekend||warnings.length>0||draft.some(row=>row.downstream||row.review),
      blocked:!reviewedOperatingDate||pendingReviews||warnings.some(message=>message.startsWith('Proposed work includes duplicate'))};
    const token=hash(output);
    return {...output,token};
  }

  async function execute(input) {
    if(!uuid(input.requestId))throw fail('A valid rescheduling request ID is required.');
    const digest=hash(input);
    let journal=await getSql('SELECT * FROM production_reschedules WHERE id=?',[input.requestId]);
    if(!journal) {
      const plan=await makePlan(input);
      if(plan.blocked || plan.token!==input.token || (plan.needsConfirmation&&input.confirmed!==true)) {
        throw fail('Review the current proposed dates and acknowledge the rescheduling warnings.',409);
      }
      const reason=text(input.reason,1000);
      journal=await withTransaction(async tx=>{
        const same=await getSql('SELECT * FROM production_reschedules WHERE id=?',[input.requestId],tx);
        if(same)return same;
        await pendingGuard(plan.batchId,tx);
        if(await outstanding.rescheduleReviewVersion?.(plan.batchId,tx)!==plan.reviewVersion) {
          throw fail('Manufacturing progress changed. Review the reschedule again.',409);
        }
        const latest=(await capacity.allocationRows(tx)).filter(row=>row.batch_id===plan.batchId);
        if(hash(latest.sort((a,b)=>a.allocation_id.localeCompare(b.allocation_id)))!==
          hash(plan.draft.map(item=>item.row).sort((a,b)=>a.allocation_id.localeCompare(b.allocation_id)))) {
          throw fail('Allocations changed. Review the reschedule again.',409);
        }
        const record={id:input.requestId,batch_id:plan.batchId,digest,status:'pending',
          payload:JSON.stringify({...plan,reason,actor:'admin'}),recorded_at:clock().toISOString()};
        await runSql('INSERT INTO production_reschedules (id,batch_id,digest,status,payload,recorded_at) VALUES (?,?,?,?,?,?)',
          [record.id,record.batch_id,digest,record.status,record.payload,record.recorded_at],tx);
        return record;
      });
    }
    if(journal.digest!==digest)throw fail('This request ID belongs to another reschedule.',409);
    return resume(journal);
  }

  function calendarMoveInput(plan){
    if(plan.kind==='production-card')return {kind:plan.kind,batch_id:plan.batchId,sourceDate:plan.source,targetDate:plan.moveCook?plan.target:plan.source,sourceRevision:plan.sourceRevision,targetRevision:plan.moveCook?plan.targetRevision:plan.sourceRevision,moveCook:plan.moveCook,workChanges:plan.workChanges,reviewedOperatingDate:true};
    return {kind:'batch',batch_id:plan.batchId,sourceDate:plan.source,targetDate:plan.target,sourceRevision:plan.sourceRevision,targetRevision:plan.targetRevision,reviewedOperatingDate:plan.reviewedOperatingDate,reviewedTaskDates:plan.dateChanges};
  }

  async function resume(journal) {
    if(journal.status==='done')return {...JSON.parse(journal.result),replayed:true};
    if(journal.status==='aborted')throw fail('The calendar move was rejected. Reload and prepare a new reschedule.',409);
    const plan=JSON.parse(journal.payload);
    if(onScheduleChange) {
      return withTransaction(async tx=>{
        const current=await getSql('SELECT * FROM production_reschedules WHERE id=?',[journal.id],tx);
        if(current.status==='done')return {...JSON.parse(current.result),replayed:true};
        const rows=await require('./move-calendar-event')(calendarMoveInput(plan),{
          database:calendarDb,withTransaction:operation=>operation(tx),getSql,runSql,onScheduleChange,
          writeReceipt:(receiptTx,result)=>runSql('INSERT INTO production_calendar_move_receipts VALUES (?,?)',[journal.id,JSON.stringify(result)],receiptTx)
        });
        return finishAllocations(journal,plan,rows,false,tx);
      },primaryDb).catch(async error=>{
        if(error.status===400||error.status===409) {
          // The primary transaction rolled back, so there is no partial move to reconcile.
          await runSql("UPDATE production_reschedules SET status='aborted' WHERE id=? AND status='pending'",[journal.id]);
          throw error;
        }
        return {status:'calendar_unconfirmed',requestId:journal.id,message:'Could not confirm the primary reschedule. Retry the same request.'};
      });
    }
    const receipt=tx=>getSql('SELECT rows_json FROM production_calendar_move_receipts WHERE id=?',[journal.id],tx||calendarDb);
    let rows;
    try {
      rows=await require('./move-calendar-event')(calendarMoveInput(plan),{
        database:calendarDb,withTransaction,getSql,runSql,onScheduleChange,
        readReceipt:async tx=>{const found=await receipt(tx);return found?JSON.parse(found.rows_json):null;},
        writeReceipt:(tx,result)=>runSql('INSERT INTO production_calendar_move_receipts VALUES (?,?)',[journal.id,JSON.stringify(result)],tx)
      });
    } catch(error) {
      let saved;
      try { saved=await receipt(); }
      catch { return {status:'calendar_unconfirmed',requestId:journal.id,message:'Could not confirm the calendar move. Retry this same reschedule.'}; }
      if(saved) rows=JSON.parse(saved.rows_json);
      else if(error.status===409 || error.status===400) {
        await runSql("UPDATE production_reschedules SET status='aborted' WHERE id=? AND status='pending'",[journal.id]);
        throw error;
      } else return {status:'calendar_unconfirmed',requestId:journal.id,message:'Could not confirm the calendar move. Retry this same reschedule.'};
    }
    let mirrorPending=false;
    if(split) {
      try {
        const latest=await Promise.all(rows.map(row=>getSql(sql,[row.schedule_date],calendarDb)));
        if(latest.some((row,index)=>revision(row)!==rows[index].revision)) mirrorPending=true;
        else await withTransaction(async tx=>{
          for(const row of rows) await runSql(`INSERT INTO schedule_days (schedule_date,tasks,updated_at)
            VALUES (?,?,datetime('now')) ON CONFLICT(schedule_date) DO UPDATE SET tasks=excluded.tasks,updated_at=excluded.updated_at`,
            [row.schedule_date,row.tasks],tx);
        },primaryDb);
      } catch {mirrorPending=true;}
    }
    try {
      return await withTransaction(async tx=>{
        const current=await getSql('SELECT * FROM production_reschedules WHERE id=?',[journal.id],tx);
        if(current.status==='done')return {...JSON.parse(current.result),replayed:true};
        return finishAllocations(journal,plan,rows,mirrorPending,tx);
      });
    } catch(error) {
      return {status:'allocations_pending',rows,requestId:journal.id,mirrorPending,
        message:error.status?error.message:'The calendar moved. Associated allocation saves are pending. Retry this reschedule.'};
    }
  }
  async function finishAllocations(journal,plan,rows,mirrorPending,tx) {
    const active=await capacity.allocationRows(tx);
    for(const change of plan.actions) {
      const row=active.find(row=>row.allocation_id===change.row.allocation_id);
      if(!row||row.revision!==change.row.revision)throw fail('An allocation changed during the reschedule. Manual reconciliation is required.',409);
      await capacity.appendReschedule(row,change.action==='move'?change.proposed:null,
        [(plan.kind==='production-card'?'Work rescheduled '+plan.workDate:'Cook rescheduled '+plan.source)+' → '+plan.target,plan.reason].filter(Boolean).join(' · '),clock().toISOString(),tx);
    }
    const result={status:'done',rows,mirrorPending,requestId:journal.id};
    await runSql("UPDATE production_reschedules SET status='done',result=? WHERE id=?",[JSON.stringify(result),journal.id],tx);
    return result;
  }

  async function retry(id) {
    if(!uuid(id))throw fail('Choose a rescheduling request.');
    const journal=await getSql('SELECT * FROM production_reschedules WHERE id=?',[id]);
    if(!journal)throw fail('Reschedule not found.',404);
    return resume(journal);
  }
  async function reconcile(id,body) {
    if(!uuid(id)||body.confirmed!==true||!text(body.reason,1000))throw fail('Confirm preserving current allocations and give a reconciliation reason.');
    const receipt=await getSql('SELECT rows_json FROM production_calendar_move_receipts WHERE id=?',[id],calendarDb);
    if(!receipt)throw fail('The calendar move must be confirmed before reconciling its allocations.',409);
    return withTransaction(async tx=>{
      const journal=await getSql('SELECT * FROM production_reschedules WHERE id=?',[id],tx);
      if(!journal || journal.status!=='pending')throw fail('There is no pending reschedule to reconcile.',409);
      const result={status:'done',requestId:id,rows:JSON.parse(receipt.rows_json),mirrorPending:split,
        reconciled:true,reconciliationReason:text(body.reason,1000),reconciledAt:clock().toISOString()};
      await runSql("UPDATE production_reschedules SET status='done',result=? WHERE id=?",[JSON.stringify(result),id],tx);
      return result;
    });
  }
  async function historyFor(ids) {
    const result=new Map();
    for(let index=0;index<ids.length;index+=200) {
      const chunk=ids.slice(index,index+200);
      const rows=await allSql(`SELECT id,batch_id,status,payload,result,recorded_at FROM production_reschedules
        WHERE batch_id IN (${chunk.map(()=>'?').join(',')}) ORDER BY recorded_at,rowid`,chunk);
      for(const row of rows) {
        const plan=JSON.parse(row.payload);
        const outcomes=row.result?JSON.parse(row.result):null;
        if(!result.has(row.batch_id))result.set(row.batch_id,[]);
        result.get(row.batch_id).push({id:row.id,source:plan.source,target:plan.target,status:row.status,recordedAt:row.recorded_at,
          changes:plan.actions.map(change=>({requirementId:change.row.requirement_id,from:change.row.work_date,to:outcomes?.reconciled?change.row.work_date:change.proposed,proposed:change.proposed})),
          mirrorPending:outcomes?.mirrorPending===true,reconciled:outcomes?.reconciled===true});
      }
    }
    return result;
  }
  async function history(id) {
    if(!uuid(id))throw fail('Choose a production batch.');
    return (await allSql('SELECT id,status,payload,result,recorded_at FROM production_reschedules WHERE batch_id=? ORDER BY recorded_at DESC,rowid DESC',[id]))
      .map(row=>({id:row.id,status:row.status,recordedAt:row.recorded_at,...JSON.parse(row.payload),
        outcome:row.result?JSON.parse(row.result):null}));
  }
  function register(app) {
    const route=(method,path,handle)=>app[method]('/admin/production-rescheduling'+path,async(req,res)=>{
      if(!requireAdmin(req,res))return;
      res.set('Cache-Control','no-store');
      try{res.json(await handle(req));}
      catch(error){
        if(!error.status)console.error('Batch rescheduling:',error.message);
        res.status(error.status||500).json({message:error.status?error.message:'The batch reschedule could not be confirmed.'});
      }
    });
    route('post','/preview',req=>makePlan(req.body||{}));
    route('post','/apply',req=>execute(req.body||{}));
    route('post','/retry/:id',req=>retry(req.params.id));
    route('post','/reconcile/:id',req=>reconcile(req.params.id,req.body||{}));
    route('get','/history/:id',req=>history(req.params.id));
  }
  return {initialize,register,pendingGuard,makePlan,execute,retry,history,historyFor};
};
module.exports.translatedDate=translatedDate;
