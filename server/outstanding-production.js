const { randomUUID, createHash } = require('node:crypto');
const { uuid,batches } = require('./production-identity');
const { date,fail,text } = require('./production-requirement-config');
const { centralDay,centralMidnight,nextDay } = require('./production-labor');
const { KEYS } = require('./batch-checklist');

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
  evidence,labor,requirements:profiles,requireAdmin,rescheduleGuard=async()=>{},clock=()=>new Date()}) {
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
    await runSql('CREATE INDEX IF NOT EXISTS production_checklist_history ON production_checklist_observations(batch_id,step,id)');
  }
  async function observeChecklist(previous,saved) {
    const before=new Map(batches(parseCalendar(previous?.tasks) || {}).map(entry=>[entry.batch.batch_id,entry.batch.checklist || {}]));
    const changed=[];
    for(const entry of batches(parseCalendar(saved.tasks))) {
      const id=entry.batch.batch_id;
      if(!uuid(id)) continue;
      for(const step of KEYS) {
        const checked=Boolean(entry.batch.checklist?.[step]);
        if(checked!==Boolean(before.get(id)?.[step])) changed.push([id,step,Number(checked),saved.revision]);
      }
    }
    if(!changed.length) return;
    const now=clock().toISOString();
    await withTransaction(async tx=>{
      for(const row of changed) await runSql(`INSERT INTO production_checklist_observations
        (batch_id,step,checked,calendar_revision,recorded_at) VALUES (?,?,?,?,?)`,[...row,now],tx);
    });
  }
  async function checklistEvidence(batchId,tx) {
    const rows=await allSql(`SELECT * FROM production_checklist_observations a WHERE ${batchId?'a.batch_id=? AND ':''}
      a.id=(SELECT MAX(b.id) FROM production_checklist_observations b WHERE b.batch_id=a.batch_id AND b.step=a.step)`,batchId?[batchId]:[],tx);
    return new Map(rows.map(row=>[scopeKey(row.batch_id,row.step),row]));
  }
  function completion(audited,checklist,observations,id) {
    if(!audited) return null;
    if(terminal.has(audited.status)) return {status:audited.status,source:'manual review',
      completedAt:audited.status==='completed'?audited.completedAt || audited.recordedAt:null,employeeId:audited.employeeId??null};
    if(!audited.checklistKey || !checklist?.[audited.checklistKey]) return null;
    const observed=observations.get(scopeKey(id,audited.checklistKey));
    return {status:'completed',source:'reviewed checklist link',completedAt:observed?.checked?observed.recorded_at:null,employeeId:null};
  }
  function review(row) {return row?{...JSON.parse(row.payload),revision:row.revision,recordedAt:row.recorded_at}:null;}
  async function reviews(batchId,tx) {
    return allSql(`SELECT a.* FROM production_work_reviews a WHERE ${batchId?'a.batch_id=? AND ':''}
      a.revision=(SELECT MAX(b.revision) FROM production_work_reviews b WHERE b.batch_id=a.batch_id AND b.requirement_id=a.requirement_id)`,
      batchId?[batchId]:[],tx);
  }

  async function catalog(tx) {
    const [calendar,events,allocations,retained,observations]=await Promise.all([
      calendarRows(),reviews(undefined,tx),capacity.allocationRows(tx),
      allSql(`SELECT s.batch_id,s.item_id,s.id,s.snapshot_json FROM production_forecast_snapshots s
        WHERE s.revision=(SELECT MAX(revision) FROM production_forecast_snapshots r WHERE r.batch_id=s.batch_id)`,[],tx),checklistEvidence(undefined,tx)
    ]);
    const saved=retained.map(row=>({...row,...JSON.parse(row.snapshot_json)}));
    const forecasts=await capacity.demandCatalog(saved);
    const dateNow=centralDay(clock());
    const byId=new Map(forecasts.map(row=>[row.id,row]));
    const reviewMap=new Map(events.map(row=>[scopeKey(row.batch_id,row.requirement_id),review(row)]));
    const byBatch=new Map();
    for(const row of allocations) {
      if(!byBatch.has(row.batch_id)) byBatch.set(row.batch_id,[]);
      byBatch.get(row.batch_id).push(row);
    }
    const items=new Map(), duplicates=new Set();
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
      const forecast=byId.get(id), record=reviewMap.get(scopeKey(id,batchKey));
      const active=byBatch.get(id)||[];
      const lines=new Map((forecast?.estimate?.rows||[]).map(line=>[line.id,line]));
      for(const row of active) if(!lines.has(row.requirement_id)) lines.set(row.requirement_id,{id:row.requirement_id,name:'Earlier forecast requirement',phase:'Unclassified'});
      for(const row of events) if(row.batch_id===id && row.requirement_id!==batchKey && !lines.has(row.requirement_id)) {
        const prior=review(row);
        lines.set(row.requirement_id,{id:row.requirement_id,name:prior.name || 'Reviewed requirement',phase:prior.phase || 'Unclassified'});
      }
      const requirements=[...lines.values()].map(line=>{
        const audited=reviewMap.get(scopeKey(id,line.id));
        const confirmed=completion(audited,entry.batch.checklist,observations,id);
        const assigned=active.filter(row=>row.requirement_id===line.id);
        const measurement=measures(line,assigned,dateNow);
        const needsReconciliation=assigned.some(row=>row.snapshot_id!==forecast?.snapshotId);
        return { ...measurement,id:line.id,name:line.name,phase:line.phase,status:confirmed?.status || audited?.status ||
          (assigned.length?'scheduled':'ready'),review:audited,completion:confirmed,progress:confirmed?.status==='completed'?100:audited?.progress??null,
          allocations:assigned,
          futureOnComplete:confirmed?.status==='completed' && assigned.some(row=>row.work_date>=dateNow),
          overdue:!confirmed && assigned.some(row=>row.work_date<dateNow),
          needsReconciliation, unallocated:needsReconciliation?null:measurement.unallocated,
          potentialExcess:needsReconciliation?measurement.excess:null,excess:needsReconciliation?null:measurement.excess };
      });
      const checked=KEYS.filter(check=>entry.batch.checklist?.[check]).length;
      const marked=Boolean(record || requirements.some(req=>req.review));
      const tracked=Boolean(forecast?.snapshotId || active.length || marked);
      const historical=!tracked && (row.schedule_date<dateNow || !permanent);
      const closed=terminal.has(record?.status) || (requirements.length>0 && requirements.every(req=>terminal.has(req.status)) && !forecast?.estimate?.pending?.length);
      const priority=record?.priority ?? Number(entry.batch.priority || 2);
      items.set(id,{id,permanent,name:entry.name,itemId:forecast?.itemId ?? null,brand:entry.type,
        cookDate:row.schedule_date,quantity:entry.batch.units || null,basis:forecast?.estimate?.scheduledBasis ?? null,
        snapshotId:forecast?.snapshotId ?? null,version:forecast?.estimate?.version ?? null,
        knownForecast:forecast?.estimate?.knownLaborSeconds==null?null:forecast.estimate.knownLaborSeconds/3600,
        approvedForecast:forecast?.stale||forecast?.estimate?.totalLaborSeconds==null?null:forecast.estimate.totalLaborSeconds/3600,
        status:record?.status || (historical?'unresolved':closed?'completed':'ready'),
        forecastStatus:!forecast?.estimate?'missing':forecast.stale?'stale':forecast.estimate.totalLaborSeconds==null?'incomplete':'complete',
        pending:forecast?.estimate?.pending || [],historical,closed,priority,target:record?.target || null,review:record,
        checklist:{checked,total:KEYS.length,steps:entry.batch.checklist || {}},requirements,missingCalendar:Boolean(missingCalendar),
        warnings:[...(checked?['Checklist activity requires review before confirming specific requirements.']:[]),
          ...(!permanent?['This legacy batch needs a permanent calendar identity before it can be scheduled or reviewed here.']:[]),
          ...(missingCalendar?['This batch is retained from forecast or review history. Its current calendar entry is unavailable.']:[]),
          ...(!forecast?.estimate?['No usable saved forecast or unresolved product mapping.']:[])]});
    }
    for(const id of duplicates) {
      const item=items.get(id);item.warnings.push('The permanent batch ID has multiple calendar owners. Resolve the calendar identity before scheduling.');
      item.forecastStatus='unresolved';item.duplicate=true;
    }
    return [...items.values()];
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
      if(query.scope==='historical' ? !row.historical : query.scope==='closed' ? !row.closed : query.scope!=='all' && (row.historical||row.closed)) return false;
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
    return {total:match.length,page,pageSize:20,rows:match.slice((page-1)*20,page*20)};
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
  async function details(id) {
    const batch=await findBatch(id);
    const history=await snapshots.history(id);
    let currentPreview=null;
    if(history.batch && history.snapshots[0]?.reviewNeeded && history.batch.itemId===history.snapshots[0].item_id) {
      const latest=history.snapshots[0];
      currentPreview=await profiles.forecastPreview(latest.profile_version_id,{batchQuantity:history.batch.quantity,
        apply:latest.estimate.apply,skip:latest.estimate.skip,occurrences:latest.estimate.occurrences}).catch(()=>null);
    }
    let actual=null,output=null, evidenceWarning=null;
    if(batch.itemId) {
      const data=await Promise.allSettled([labor.batchActual(id,batch.itemId),evidence.output(id)]);
      actual=data[0].status==='fulfilled'?data[0].value:null;
      output=data[1].status==='fulfilled'?data[1].value:null;
      if(data.some(row=>row.status==='rejected')) evidenceWarning='Some actual labor or output evidence could not be retrieved.';
    }
    const original=history.snapshots.at(-1),latest=history.snapshots[0];
    const left=new Map((original?.estimate.rows||[]).map(row=>[row.id,row]));
    const right=new Map((latest?.estimate.rows||[]).map(row=>[row.id,row]));
    const reconciliation=[...new Set([...left.keys(),...right.keys()])].map(id=>{
      const a=left.get(id),b=right.get(id);
      return {id,name:b?.name||a.name,original:a?.laborSeconds??null,latest:b?.laborSeconds??null,
        change:!a?'added':!b?'removed':a.laborBasis!==b.laborBasis?'basis changed':a.laborSeconds!==b.laborSeconds?'estimate changed':'unchanged'};
    });
    return {batch,history:history.snapshots,currentPreview,actual,output,evidenceWarning,reconciliation,
      reviews:(await allSql('SELECT * FROM production_work_reviews WHERE batch_id=? ORDER BY recorded_at DESC,revision DESC LIMIT 100',[id])).map(row=>({requirementId:row.requirement_id,...review(row)}))};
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
        checklistKey,progress:body.status==='completed'?100:progress,employeeId,completedAt:body.status==='completed'?completedAt||now:null,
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

  async function schedule(rawDate,employeeId=null,employee=false) {
    const day=date(rawDate,false);
    const [rows,people]=await Promise.all([catalog(),allSql('SELECT id,name FROM employee_choices')]);
    const names=new Map(people.map(person=>[person.id,person.name]));
    const published=[];
    for(const batch of rows) for(const req of batch.requirements) for(const allocation of req.allocations) {
      if(allocation.work_date!==day || (employee && allocation.employee_id!=null && allocation.employee_id!==employeeId)) continue;
      published.push({id:allocation.allocation_id,batchId:batch.id,itemId:batch.itemId,product:batch.name,cookDate:batch.cookDate,workDate:day,
        requirement:req.name,phase:req.phase,status:batch.closed?'closed':req.status,hours:allocation.minutes/60,
        employee:names.get(allocation.employee_id) || (allocation.employee_id?'Unresolved employee':null),
        warning:!employee && (req.needsReconciliation||batch.forecastStatus==='stale')?'Forecast reconciliation required':null});
    }
    return published;
  }
  async function overview(rawFrom,rawTo) {
    const from=date(rawFrom,false),to=date(rawTo,false);
    if(Date.parse(to)-Date.parse(from)>42*86400000 || from>to) throw fail('Choose up to six weeks.');
    const [rows,people]=await Promise.all([catalog(),allSql('SELECT id,name FROM employee_choices')]);
    const names=new Map(people.map(person=>[person.id,person.name]));
    const active=rows.filter(row=>!row.closed && !row.historical);
    const older=active.filter(row=>row.cookDate<from);
    const requirements=active.flatMap(row=>row.requirements.filter(req=>!terminal.has(req.status)));
    const known=older.flatMap(row=>row.requirements.filter(req=>!terminal.has(req.status))).map(req=>req.unallocated).filter(value=>value!=null);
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
      unknown:active.filter(row=>row.forecastStatus!=='complete').length,days};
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
    app.get(root+'/overview',wrap(true,req=>overview(req.query.from,req.query.to)));
    app.get(root+'/schedule',wrap(true,req=>schedule(req.query.date)));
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
    app.post(root+'/batches/:id/review',wrap(true,req=>saveReview(req.params.id,req.body || {})));
    app.post(root+'/allocations/preview',wrap(true,req=>allocationPreview(req.body || {})));
    app.post(root+'/allocations',wrap(true,req=>saveAllocation(req.body || {})));
    app.get('/production-scheduled-work',wrap(false,req=>{
      const employee=Number(req.query.employee);
      if(req.query.employee && (!Number.isSafeInteger(employee)||employee<1)) throw fail('Choose an employee.');
      return schedule(req.query.date,employee || null,true);
    }));
  }
  return {initialize,register,board,details,findBatch,rescheduleReviewVersion,saveReview,guard,allocationPreview,schedule,overview,observeChecklist};
};
module.exports.measures=measures;
