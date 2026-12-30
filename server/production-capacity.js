const legacyArchive=require('./legacy-task-archive');
const { randomUUID,createHash } = require('node:crypto');
const { date,fail,text } = require('./production-requirement-config');
const { uuid,batches,generatedTasks } = require('./production-identity');
const facilityTasks=require('../public/facility-task-model');
const plannedLabor=require('./planned-process-labor');
const { daysBetween,addDay,weekly,exception,sourcesFor,weekday,instant } = require('./production-availability');

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const hours = value => typeof value === 'number' && Number.isFinite(value) && value > 0 && value <= 100000;
const positiveId = value => Number.isSafeInteger(value) && value > 0;
const json = value => JSON.parse(value.payload);
const key = (employee,kind,day) => JSON.stringify([employee,kind,day]);
function compare(available,known,completeAvailability,completeDemand) {
  const complete = completeAvailability && completeDemand;
  return {complete,shortage:completeAvailability && known > available ? known-available : complete ? 0 : null,
    unused:complete ? Math.max(0,available-known) : null,balance:complete ? available-known : null};
}

function dayForOffset(start,offset) {
  let day = start;
  while (weekday(day) === 0 || weekday(day) === 6) day = addDay(day,1);
  while (offset-- > 0) {
    do { day = addDay(day,1); } while (weekday(day) === 0 || weekday(day) === 6);
  }
  return day;
}
function legacyAllocations(calendar,parse,from,to,resolve) {
  const lines = [];
  for (const row of calendar) {
    const payload = parse(row.tasks);
    const generated = new Set(generatedTasks(payload).map(entry=>entry.task));
    const ordinary=new Set(payload.tasks||[]);
    for (const task of [...ordinary,...(payload.processingTasks || [])]) {
      if (!task?.text) continue;
      if(task.processKey&&plannedLabor.isExplicit(task)){
        for(const entry of task.plannedLaborAllocations)if(entry.date>=from&&entry.date<=to)lines.push({date:entry.date,name:task.text,taskId:task.batch_task_id,batchId:task.batch_id,requirementId:task.requirementId,processKey:task.processKey,generated:true,adaptive:true,planningAllocation:true,hours:entry.seconds/3600,assignments:[{employeeId:null,hours:entry.seconds/3600}],unresolved:false});
        continue;
      }
      if(task.processKey&&!/^\d{4}-\d\d-\d\d$/.test(task.scheduleDate||''))continue;
      const parent=task.processKey?batches(payload).find(row=>row.batch.batch_id===task.batch_id):null;
      const productionGenerated = generated.has(task);
      if(productionGenerated&&legacyArchive.fullyArchived(task,row.schedule_date))continue;
      const facility=ordinary.has(task)&&facilityTasks.isFacility(task);
      if(facility&&(task.facilityTask||task.facilityEmployeeId||task.facilityEmployee)){
        for(const day of facilityTasks.plannedDays(task,row.schedule_date))if(day.date>=from&&day.date<=to)lines.push({
          date:day.date,name:task.text,taskId:task.facilityTaskId,batchId:null,facility:true,generated:false,
          assignments:day.assignments.map(entry=>({...entry,employeeId:entry.employeeId||resolve(entry.name)})),hours:day.hours,unresolved:day.unresolved,
          actualHours:task.facilityActuals?.[day.date]?.hours??null});
        continue;
      }
      const start = /^\d{4}-\d\d-\d\d$/.test(task.scheduleDate || '') && Number.isFinite(Date.parse(task.scheduleDate))
        ? task.scheduleDate : row.schedule_date;
      const planned = Math.max(0,Number(task.totalHours) || 0);
      const span = Math.max(1,Math.min(366,Math.trunc(Number(task.days) || 1)));
      const dated = new Map();
      for (const assignment of Array.isArray(task.assignments) ? task.assignments : []) {
        const offset = Number(assignment.dayIndex), amount = Number(assignment.hours);
        if (!hours(amount) || !Number.isInteger(offset) || offset < 0 || offset >= span) continue;
        const workDate = task.workDates?.[offset]||(task.processKey&&span===1?start:dayForOffset(start,offset));
        if (!dated.has(workDate)) dated.set(workDate,[]);
        dated.get(workDate).push({employeeId:resolve(assignment.employee),hours:amount,name:assignment.employee});
      }
      const assigned = [...dated.values()].flat().reduce((sum,a)=>sum+a.hours,0);
      const remaining = Math.max(0,planned-assigned);
      const explicit = !productionGenerated || Boolean(task.scheduleDate && (task.processKey||task.generatedTaskPlanned));
      const startDay = task.workDates?.[0]||(task.processKey&&span===1?start:dayForOffset(start,0));
      if (remaining && explicit && span === 1) {
        if (!dated.has(startDay)) dated.set(startDay,[]);
        dated.get(startDay).push({employeeId:null,hours:remaining});
      }
      const unresolved = Boolean((remaining && (!explicit || span !== 1)) || assigned > planned);
      if (unresolved && !dated.has(startDay)) dated.set(startDay,[]);
      for (const [day,assignments] of dated) if (day >= from && day <= to && !task.legacyArchivedDays?.some(record=>record.date===day)) lines.push({
        date:day,name:task.text,taskId:task.batch_task_id ?? null,batchId:task.batch_id ?? null,
        ...(task.processKey?{processKey:task.processKey,requirementId:task.requirementId,processCompleted:Boolean(parent?.batch.checklist?.[task.processKey])}:{}),
        generated:productionGenerated,...(facility?{facility:true,actualHours:task.facilityActuals?.[day]?.hours??null}:{}),assignments,hours:assignments.reduce((sum,a)=>sum+a.hours,0),unresolved
      });
    }
  }
  return lines;
}

module.exports = function capacity({allSql,getSql,runSql,withTransaction,calendarRows,parseCalendar,
  snapshots,requirements,labor,requireAdmin,allocationGuard=async()=>{},rescheduleGuard=async()=>{},location='IL',clock=()=>new Date(),adaptive}) {
  const currentAvailability = `SELECT a.* FROM production_availability_events a JOIN (
    SELECT employee_id,kind,effective_date,MAX(revision) AS version FROM production_availability_events WHERE effective_date <= ?
    GROUP BY employee_id,kind,effective_date) latest ON latest.employee_id=a.employee_id AND latest.kind=a.kind
    AND latest.effective_date=a.effective_date AND latest.version=a.revision`;
  const currentAllocations = `SELECT a.* FROM production_capacity_allocations a JOIN (
    SELECT allocation_id,MAX(revision) AS version FROM production_capacity_allocations GROUP BY allocation_id
  ) latest ON latest.allocation_id=a.allocation_id AND latest.version=a.revision WHERE a.cancelled=0`;

  async function initialize() {
    for (const sql of [
      `CREATE TABLE IF NOT EXISTS production_facility_override_events (
        location TEXT NOT NULL, override_id TEXT NOT NULL, revision INTEGER NOT NULL, from_date TEXT NOT NULL, to_date TEXT NOT NULL,
        payload TEXT NOT NULL, deleted INTEGER NOT NULL, actor TEXT NOT NULL, recorded_at TEXT NOT NULL,
        PRIMARY KEY(location,override_id,revision))`,
      `CREATE TABLE IF NOT EXISTS production_capacity_requests (
        id TEXT PRIMARY KEY, digest TEXT NOT NULL, result TEXT NOT NULL, recorded_at TEXT NOT NULL)`,
      `CREATE TABLE IF NOT EXISTS production_availability_events (
        employee_id INTEGER NOT NULL REFERENCES employee_choices(id),kind TEXT NOT NULL CHECK(kind IN ('weekly','exception')),
        effective_date TEXT NOT NULL, revision INTEGER NOT NULL,payload TEXT NOT NULL,notes TEXT NOT NULL, recorded_at TEXT NOT NULL,
        PRIMARY KEY(employee_id,kind,effective_date,revision))`,
      `CREATE TABLE IF NOT EXISTS production_capacity_allocations (
        allocation_id TEXT NOT NULL, revision INTEGER NOT NULL, batch_id TEXT NOT NULL,
        snapshot_id TEXT NOT NULL REFERENCES production_forecast_snapshots(id), requirement_id TEXT NOT NULL, work_date TEXT NOT NULL,
        minutes REAL NOT NULL CHECK(minutes > 0), employee_id INTEGER REFERENCES employee_choices(id), legacy_task_id TEXT,
        notes TEXT NOT NULL, cancelled INTEGER NOT NULL CHECK(cancelled IN (0,1)), recorded_at TEXT NOT NULL,
        PRIMARY KEY(allocation_id,revision))`,
      'CREATE INDEX IF NOT EXISTS production_availability_effective ON production_availability_events(effective_date)',
      'CREATE INDEX IF NOT EXISTS production_capacity_work_date ON production_capacity_allocations(work_date)',
      'CREATE INDEX IF NOT EXISTS production_capacity_batch ON production_capacity_allocations(batch_id,snapshot_id)'
    ]) await runSql(sql);
  }
  const roster = tx => allSql('SELECT id,name,active FROM employee_choices ORDER BY active DESC,name',[],tx);
  function views(events,employeeId,date,scenario,facility) {
    const history = events.filter(row=>row.employee_id===employeeId);
    const schedule = day => {
      const row = history.find(row=>row.kind==='weekly' && row.effective_date<=day);
      return row ? json(row) : null;
    };
    const exceptions = day => {
      const row = history.find(row=>row.kind==='exception' && row.effective_date===day);
      const base = row ? json(row) : null;
      if (!scenario || day!==date) return base;
      if (base?.mode==='off') return base;
      const combined = { ...base, mode:base?.mode==='replace' ? 'replace' : 'adjust' };
      for (const kind of ['shifts','breaks','commitments','absences']) combined[kind]=[...(base?.[kind] || []),...(scenario[kind] || [])];
      if(Object.hasOwn(scenario,'vault'))combined.vault=scenario.vault;
      return combined;
    };
    return sourcesFor(date,schedule,exceptions,facility?{...facility,employeeId,employeeEnds:facility.employeeEnds?.[date]}:null,location);
  }
  const eventsThrough = (day,tx) => allSql(currentAvailability + ' ORDER BY a.effective_date DESC,a.employee_id,a.kind', [day],tx);

  const facilityRows=tx=>allSql(`SELECT a.* FROM production_facility_override_events a WHERE location=? AND revision=(
    SELECT MAX(b.revision) FROM production_facility_override_events b WHERE b.location=a.location AND b.override_id=a.override_id)
    AND deleted=0 ORDER BY from_date`,[location||'local'],tx);
  const facilityFor=(rows,day)=>{const row=rows.find(row=>row.from_date<=day&&row.to_date>=day);return row?{...json(row),id:row.override_id,revision:row.revision}:null;};
  async function facilityPreview(body,tx){
    const rows=await facilityRows(tx),prior=body.overrideId?rows.find(row=>row.override_id===body.overrideId):null;
    if(body.overrideId&&(!prior||prior.revision!==body.revision))throw fail('Facility override changed. Reload before editing.',409);
    const deleted=body.deleted===true;
    if(deleted&&!prior)throw fail('Choose an existing facility override.');
    const from=deleted?prior.from_date:date(body.from,false),to=deleted?prior.to_date:date(body.to,false),days=daysBetween(from,to,366);
    const mode=body.mode,reason=text(body.reason,1000),reviewer=text(body.reviewer,120);
    if(!deleted&&!['closed','fixed','half','custom'].includes(mode))throw fail('Choose a facility override type.');
    const payload=deleted?json(prior):{mode,reason,employeeEnds:{}};
    if(!deleted&&['fixed','custom'].includes(mode)){
      for(const day of days){const a=instant(day,body.start,location),b=instant(day,body.end,location);
        if(a>=b||body.start>='24:00'||body.end>'24:00')throw fail('Choose facility hours within the selected date.');}
      Object.assign(payload,{start:body.start,end:body.end});
    }
    const [people,events]=await Promise.all([roster(tx),eventsThrough(to,tx)]),active=people.filter(person=>person.active);
    if(!deleted&&mode==='half')for(const [day,ends] of Object.entries(body.employeeEnds||{})){
      if(!days.includes(day)||!ends||typeof ends!=='object')throw fail('Choose employee adjustments within the range.');
      payload.employeeEnds[day]={};
      for(const [employee,end] of Object.entries(ends)){
        if(!active.some(person=>String(person.id)===employee)||end>'24:00')throw fail('Choose valid employee ending times.');
        instant(day,end,location);payload.employeeEnds[day][employee]=end;
      }
    }
    const others=rows.filter(row=>row.override_id!==prior?.override_id);
    if(!deleted&&others.some(row=>row.from_date<=to&&row.to_date>=from))throw fail('Facility overrides overlap. Edit or remove the existing override first.',409);
    const affected=prior?daysBetween([from,prior.from_date].sort()[0],[to,prior.to_date].sort().at(-1),732):days;
    const allEvents=affected.at(-1)>to?await eventsThrough(affected.at(-1),tx):events;
    const preview=affected.map(day=>({date:day,employees:active.map(person=>({id:person.id,name:person.name,
      before:views(allEvents,person.id,day,null,facilityFor(rows,day)).net,
      ...views(allEvents,person.id,day,null,!deleted&&day>=from&&day<=to?payload:facilityFor(others,day))}))}));
    return {token:hash([rows,allEvents,active,from,to,payload,deleted,reviewer]),from,to,payload,deleted,reviewer,preview};
  }
  async function saveFacility(body){return mutate(body,'facility',async(tx,now)=>{
    const plan=await facilityPreview(body,tx);
    if(body.confirmed!==true||body.token!==plan.token)throw fail('Confirm a current facility override preview.',409);
    const id=body.overrideId||randomUUID();
    await runSql('INSERT INTO production_facility_override_events VALUES (?,?,?,?,?,?,?,?,?)',
      [location||'local',id,(body.revision||0)+1,plan.from,plan.to,JSON.stringify(plan.payload),plan.deleted?1:0,
        plan.reviewer?'admin · declared reviewer: '+plan.reviewer:'admin',now],tx);
    return {id,revision:(body.revision||0)+1};
  });}

  async function setup(body,tx) {
    const employeeIds = body.employeeIds;
    if (!Array.isArray(employeeIds) || !employeeIds.length || employeeIds.length > 150 ||
      employeeIds.some(id=>!positiveId(id)) || new Set(employeeIds).size!==employeeIds.length) throw fail('Select distinct employees.');
    const day = date(body.date,false), kind = body.kind;
    if (!['weekly','exception','absence','staffing','calendar'].includes(kind) || (kind!=='weekly' && employeeIds.length!==1)) throw fail('Choose a weekly schedule or one employee exception.');
    const staffing=kind==='staffing';
    const absence = kind === 'absence';
    const calendar=kind==='calendar';
    const dailyEdit=absence||staffing||calendar;
    if(calendar&&!['absent','half','corrected','restore','vault'].includes(body.action)) throw fail('Choose a calendar adjustment.');
    if(calendar&&body.action==='half'&&!['first','second'].includes(body.availablePortion))throw fail('Choose the available portion.');
    if(staffing&&!['working','absent','driving'].includes(body.status)) throw fail('Choose a daily staffing status.');
    if (absence && typeof body.employeeAbsent !== 'boolean') throw fail('Choose whether the employee is absent.');
    const days = kind === 'weekly' ? daysBetween(day,addDay(day,6)) : absence ? daysBetween(day,body.through || day,366) : [day];
    const payload = dailyEdit ? null : kind === 'weekly' ? weekly(body.payload) : exception(body.payload);
    const [people,events,facilities] = await Promise.all([roster(tx),eventsThrough(addDay(days.at(-1),1),tx),facilityRows(tx)]);
    const selected = employeeIds.map(id=>people.find(person=>person.id===id && person.active));
    if (selected.some(person=>!person)) throw fail('Select active employees.');
    const recordKind = dailyEdit ? 'exception' : kind;
    const edits = employeeIds.flatMap(id => (absence ? days : [day]).map(effective => {
      const prior = events.find(row=>row.employee_id===id && row.kind===recordKind && row.effective_date===effective);
      const data = prior ? json(prior) : {mode:'inherit'};
      if (dailyEdit && !(calendar&&body.action==='vault') && data.mode === 'off') data.mode = 'inherit';
      const vaultAdjustment=calendar&&body.action==='vault';
      const value=vaultAdjustment?exception({...data,calendarAdjustment:{action:'vault',reviewer:text(body.reviewer,200),reason:text(body.notes,1000)}}):calendar?exception({
        ...(body.action==='restore'?{mode:'inherit'}:body.action==='corrected'?{...body.payload,mode:'replace'}:data),
        driving:data.driving,employeeAbsent:body.action==='absent',
        absenceReason:body.notes,halfDayAbsence:body.action==='half'?body.availablePortion:null,
        calendarAdjustment:{action:body.action,role:'administrator',reviewer:text(body.reviewer,200),reason:text(body.notes,1000)}
      }):staffing?exception({...data,employeeAbsent:body.status==='absent',absenceReason:body.absenceReason,
        halfDayAbsence:body.status==='driving'?data.halfDayAbsence:null,driving:body.status==='driving'?body.driving:null}):absence
        ?exception({...data,employeeAbsent:body.employeeAbsent,halfDayAbsence:null,absenceReason:body.absenceReason}):payload;
      if(staffing&&body.status==='driving'&&!value.driving) throw fail('Choose a driving duration.');
      if(staffing||vaultAdjustment){
        if(body.vaultInherit===true)delete value.vault;
        else if(Object.hasOwn(body,'vault'))value.vault=exception({mode:'inherit',vault:body.vault}).vault;
        else if(vaultAdjustment)throw fail('Choose a Vault designation.');
      }
      return { employee_id:id,kind:recordKind,effective_date:effective,payload:JSON.stringify(value),
        notes:dailyEdit && !calendar ? prior?.notes || '' : text(body.notes,1000),revision:(prior?.revision || 0)+1 };
    }));
    const token = hash([edits,events.filter(row=>employeeIds.includes(row.employee_id)),facilities]);
    const keys = new Set(edits.map(row=>key(row.employee_id,row.kind,row.effective_date)));
    const next = [...events.filter(row=>!keys.has(key(row.employee_id,row.kind,row.effective_date))),...edits]
      .sort((a,b)=>b.effective_date.localeCompare(a.effective_date));
    return { token,edits,preview:selected.map(person=>{
      const rows = days.map(date=>({date,...views(next,person.id,date,null,facilityFor(facilities,date)),
        underlyingWarnings:views(next,person.id,date).warnings}));
      return { ...person,days:rows,total:rows.every(row=>row.net!=null) ? rows.reduce((sum,row)=>sum+row.net,0) : null };
    }) };
  }
  async function mutate(body,action,write) {
    if (!uuid(body.requestId)) throw fail('A valid request ID is required.');
    const digest = hash([action,body]);
    return withTransaction(async tx=>{
      const prior = await getSql('SELECT digest,result FROM production_capacity_requests WHERE id=?',[body.requestId],tx);
      if (prior) {
        if (prior.digest!==digest) throw fail('Request ID already used.',409);
        return JSON.parse(prior.result);
      }
      const now = clock().toISOString();
      const result = await write(tx,now);
      await runSql('INSERT INTO production_capacity_requests VALUES (?,?,?,?)',[body.requestId,digest,JSON.stringify(result),now],tx);
      return result;
    });
  }
  async function saveAvailability(body) {
    return mutate(body,'availability',async (tx,now)=>{
      const value = await setup(body,tx);
      if (body.token!==value.token) throw fail('Availability changed. Preview the current changes before saving.',409);
      if (body.confirmed!==true) throw fail('Confirm the availability preview before saving.');
      if (value.preview.some(person=>person.days.some(day=>[...day.warnings,...day.underlyingWarnings].some(message=>message.includes('Overlapping') || message.includes('nonexistent') || message.includes('Driving duration exceeds'))))) {
        throw fail('Resolve overlapping shifts and invalid local times before saving.');
      }
      for (const row of value.edits) await runSql('INSERT INTO production_availability_events VALUES (?,?,?,?,?,?,?)',
        [row.employee_id,row.kind,row.effective_date,row.revision,row.payload,row.notes,now],tx);
      return { saved:value.edits.length,preview:value.preview };
    });
  }
  async function availability(from,to,showRetired=false) {
    const days = daysBetween(from,to);
    const [people,events,facilities] = await Promise.all([roster(),eventsThrough(to),facilityRows()]);
    return {people,events:events.map(row=>({...row,payload:json(row)})),
      dates:days.map(date=>({date,facility:facilityFor(facilities,date),employees:people.filter(person=>person.active || showRetired && events.some(row=>row.employee_id===person.id && row.effective_date<=date))
        .map(person=>({...person,...views(events,person.id,date,null,facilityFor(facilities,date))}))}))};
  }

  async function allocation(body) {
    return mutate(body,'allocation',async (tx,now)=>{
      const existingId = body.allocationId;
      if (existingId && !uuid(existingId)) throw fail('Choose an allocation.');
      const prior = existingId ? await getSql('SELECT * FROM production_capacity_allocations WHERE allocation_id=? ORDER BY revision DESC LIMIT 1',[existingId],tx) : null;
      if (existingId && (!prior || prior.revision!==body.revision || prior.cancelled)) throw fail('Allocation changed. Reload before editing.',409);
      const cancelled = body.cancelled===true;
      if (cancelled && !prior) throw fail('Select an existing allocation.');
      await rescheduleGuard(prior?.batch_id || body.batchId,tx);
      let row;
      if (cancelled) row = { ...prior,notes:text(body.notes,1000) || prior.notes };
      else {
        if (!uuid(body.batchId) || !uuid(body.snapshotId) || !uuid(body.requirementId) || !hours(body.hours)) throw fail('Choose a forecast requirement and positive person-hours.');
        if (prior && prior.batch_id!==body.batchId) throw fail('An existing allocation cannot change production batches.');
        const workDate = date(body.workDate,false);
        const calendarBatch = await snapshots.batchById(body.batchId,tx);
        const saved = await getSql('SELECT * FROM production_forecast_snapshots WHERE batch_id=? ORDER BY revision DESC LIMIT 1',[body.batchId],tx);
        if (!calendarBatch || !saved || saved.id!==body.snapshotId) throw fail('Select the latest saved forecast for the current permanent batch.',409);
        const evidence = JSON.parse(saved.snapshot_json);
        if (evidence.batch.state!==calendarBatch.state||require('./production-forecast-snapshots').usesRetiredStandardLabor(evidence)) throw fail('Revise the stale forecast before allocating labor.',409);
        const line = evidence.estimate.rows.find(entry=>entry.id===body.requirementId);
        if (!line) throw fail('The requirement is not part of the selected forecast.');
        const task=(await calendarRows()).flatMap(row=>generatedTasks(parseCalendar(row.tasks))).find(({task})=>task.batch_id===body.batchId&&task.requirementId===line.id)?.task;
        if(task?.plannedLaborAllocations?.length)throw fail('This process has date-specific planned labor. Return those hours to the open pool in Schedule Batch Labor before creating a separate employee allocation.',409);
        if (body.employeeId != null && (!positiveId(body.employeeId) || !(await roster(tx)).some(person=>person.id===body.employeeId && person.active))) {
          throw fail('Select an active employee or leave the allocation open.');
        }
        const active = (await allSql(currentAllocations,[],tx)).filter(entry=>entry.allocation_id!==existingId);
        if (active.some(entry=>entry.batch_id===body.batchId && entry.requirement_id===line.id && entry.work_date===workDate &&
          entry.employee_id===(body.employeeId ?? null))) throw fail('This requirement already has an allocation for this employee or open pool on that date. Edit it.',409);
        let legacyId = body.legacyTaskId || null;
        if (legacyId) {
          if (!uuid(legacyId)) throw fail('Choose a permanent legacy task ID.');
          const matching = legacyAllocations(await calendarRows(),parseCalendar,workDate,workDate,()=>null)
            .filter(entry=>entry.taskId===legacyId && entry.batchId===body.batchId && !entry.unresolved);
          if (matching.length!==1 || Math.abs(matching[0].hours-body.hours)>1e-9 ||
            active.some(entry=>entry.work_date===workDate && entry.legacy_task_id===legacyId)) {
            throw fail('A legacy replacement needs a unique permanent task on this batch and work date with the same hours.');
          }
        }
        await allocationGuard({body,prior,line,tx});
        const override=text(body.override,1000);
        row = {batch_id:body.batchId,snapshot_id:saved.id,requirement_id:line.id,work_date:workDate,
          minutes:body.hours*60,employee_id:body.employeeId ?? null,legacy_task_id:legacyId,
          notes:[text(body.notes,1000),override && 'Reviewed override: '+override].filter(Boolean).join(' · ')};
      }
      const id = existingId || randomUUID(), revision = (prior?.revision || 0)+1;
      await runSql('INSERT INTO production_capacity_allocations VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
        [id,revision,row.batch_id,row.snapshot_id,row.requirement_id,row.work_date,row.minutes,row.employee_id,
          row.legacy_task_id,row.notes,cancelled ? 1 : 0,now],tx);
      return {id,revision};
    });
  }

  async function demandCatalog(savedRows,suppliedAdaptiveContext) {
    const calendar = (await labor.choices(undefined,undefined,{includeCompleted:true,strictProduct:true})).batches;
    const latest = savedRows || await snapshots.latestFor(calendar.map(batch=>batch.id));
    const byBatch = new Map(latest.map(row=>[row.batch_id,row]));
    const adaptiveContext=suppliedAdaptiveContext||(adaptive?await adaptive.context():null);
    return Promise.all(calendar.map(async batch=>{
      const candidate = byBatch.get(batch.id);
      const saved=batch.processPlan&&candidate?.profile_version_id!==batch.processPlan.profileVersionId?null:candidate;
      const legacyTimingRetired=Boolean(saved&&require('./production-forecast-snapshots').usesRetiredStandardLabor(saved));
      const planningEstimate=adaptiveContext?await adaptive.batchEstimates(batch,adaptiveContext,saved):null;
      return { id:batch.id,itemId:batch.item_id,name:batch.label,date:batch.date,snapshotId:saved?.id ?? null,legacyTimingRetired,legacyReference:!batch.processPlan,
        stale:Boolean(saved && (legacyTimingRetired||Number(batch.units || 0)!==(saved.batch.quantity ?? 0) || batch.item_id!==saved.item_id)),
        estimate:saved?.estimate ?? null,planningEstimate };
    }));
  }

  async function dashboard(from,to,hypothetical,projection,calendarProjection,adaptiveContext) {
    const dates = daysBetween(from,to);
    const load = (request,label) => request.catch(error=>{
      console.error(label,error.message);
      throw fail(label,503);
    });
    const [staff,calendar,catalog,allocations,aliases] = await Promise.all([
      load(availability(from,to),'Employee availability could not be retrieved.'),
      load(calendarRows(),'Calendar demand could not be retrieved.'),
      load(demandCatalog(undefined,adaptiveContext),'Forecast demand could not be retrieved.'),
      load(allSql(currentAllocations),'Forecast allocations could not be retrieved.'),
      load(allSql('SELECT name,employee_id FROM employee_name_aliases'),'Assignment identities could not be retrieved.')
    ]);
    const byBatch = new Map(catalog.map(row=>[row.id,row]));
    for (const proposed of projection ? Array.isArray(projection) ? projection : [projection] : []) {
      const index = allocations.findIndex(row=>row.allocation_id===proposed.allocation_id);
      if (index!==-1) allocations.splice(index,1);
      if (proposed.minutes>0) allocations.push(proposed);
    }
    const lookup = new Map();
    for (const {name,employee_id} of [...aliases,...staff.people.map(row=>({name:row.name,employee_id:row.id}))]) {
      const k = String(name || '').trim().toLowerCase();
      if (!lookup.has(k)) lookup.set(k,new Set());
      lookup.get(k).add(employee_id);
    }
    const resolve = name => {
      const entry = lookup.get(String(name || '').trim().toLowerCase());
      return entry?.size===1 ? [...entry][0] : null;
    };
    const effectiveCalendar = calendarProjection ? [...calendar.filter(row=>!calendarProjection.has(row.schedule_date)), ...calendarProjection.values()] : calendar;
    const excludedBatches=new Set(),excludedAllocations=new Set(),standardizedScopes=new Map();
    for(const day of effectiveCalendar){
      const payload=parseCalendar(day.tasks);
      for(const entry of batches(payload)){
        const archive=legacyArchive.archiveInfo(payload,entry,day.schedule_date);
        if(entry.batch.processPlan?.transition?.bulk)standardizedScopes.set(entry.batch.batch_id,new Set(require("./standard-processes").applicable(entry.batch.processPlan).map(row=>row.id)));
        if((archive.allArchived||entry.batch.legacyProductionHistory?.historical)&&entry.batch.batch_id)excludedBatches.add(entry.batch.batch_id);
        for(const {task} of archive.archivedTasks)if(task.batch_task_id)for(const record of task.legacyArchivedDays)excludedAllocations.add(key(task.batch_task_id,record.date,''));
      }
    }
    for(let i=allocations.length-1;i>=0;i--)if(excludedBatches.has(allocations[i].batch_id)||standardizedScopes.has(allocations[i].batch_id)&&(allocations[i].legacy_task_id||!standardizedScopes.get(allocations[i].batch_id).has(allocations[i].requirement_id))||excludedAllocations.has(key(allocations[i].legacy_task_id,allocations[i].work_date,'')))allocations.splice(i,1);
    const projectedCookDates = new Map();
    if(calendarProjection) {
      for(const row of calendarProjection.values()) for(const {batch} of batches(parseCalendar(row.tasks))) {
        projectedCookDates.set(batch.batch_id,row.schedule_date);
      }
    }
    const legacy = legacyAllocations(effectiveCalendar,parseCalendar,from,to,resolve);
    // Explicit allocations remain durable. A dated standardized process with no
    // explicit allocation reserves its active estimate exactly once.
    const completed=new Set(),remainingByRequirement=new Map(),adaptiveTasks=[];
    for(const row of effectiveCalendar){const payload=parseCalendar(row.tasks);
      for(const {batch} of batches(payload)){
        const planning=byBatch.get(batch.batch_id)?.planningEstimate;if(!planning)continue;
        for(const line of planning.rows){const identity=key(batch.batch_id,line.id,'');
          if(batch.checklist?.[line.processKey])completed.add(identity);
          else if(planning.full?.valid)remainingByRequirement.set(identity,(planning.full.remaining?.[line.processKey]||0));
          else if(line.laborSeconds!=null)remainingByRequirement.set(identity,line.laborSeconds/3600);
        }
      }
      for(const {task} of generatedTasks(payload))if(task.processKey&&task.requirementId)adaptiveTasks.push(task);
    }
    const explicitAssignments=new Set(allocations.map(row=>key(row.batch_id,row.requirement_id,'')));
    const fullBudgets=new Map([...remainingByRequirement].filter(([identity])=>byBatch.get(JSON.parse(identity)[0])?.planningEstimate?.full?.valid));
    allocations.sort((a,b)=>a.work_date.localeCompare(b.work_date)||String(a.allocation_id).localeCompare(String(b.allocation_id)));
    for(const entry of allocations){const identity=key(entry.batch_id,entry.requirement_id,'');if(completed.has(identity))entry.minutes=0;else if(fullBudgets.has(identity)){entry.minutes=Math.min(entry.minutes,fullBudgets.get(identity)*60);fullBudgets.set(identity,Math.max(0,fullBudgets.get(identity)-entry.minutes/60));}}
    for(let i=allocations.length-1;i>=0;i--)if(allocations[i].minutes===0)allocations.splice(i,1);
    legacy.sort((a,b)=>a.date.localeCompare(b.date));
    for(const entry of legacy){const identity=key(entry.batchId,entry.requirementId,'');if(completed.has(identity)){entry.hours=0;entry.assignments=[];}else if(fullBudgets.has(identity)){let limit=explicitAssignments.has(identity)?0:fullBudgets.get(identity);entry.assignments=entry.assignments.map(assignment=>{const amount=Math.min(assignment.hours,limit);limit-=amount;return {...assignment,hours:amount};}).filter(assignment=>assignment.hours>0);entry.hours=entry.assignments.reduce((sum,assignment)=>sum+assignment.hours,0);fullBudgets.set(identity,Math.max(0,fullBudgets.get(identity)-entry.hours));}}
    for(let i=legacy.length-1;i>=0;i--)if(legacy[i].hours===0&&(completed.has(key(legacy[i].batchId,legacy[i].requirementId,''))||byBatch.get(legacy[i].batchId)?.planningEstimate?.full?.valid))legacy.splice(i,1);
    for(const task of adaptiveTasks){
      const batch=byBatch.get(task.batch_id),planning=batch?.planningEstimate,identity=key(task.batch_id,task.requirementId,'');
      if(!planning||plannedLabor.isExplicit(task)||completed.has(identity)||!task.scheduleDate||task.scheduleDate<from||task.scheduleDate>to||Number(task.days||1)!==1||explicitAssignments.has(identity)||legacy.some(row=>row.taskId===task.batch_task_id))continue;
      const amount=remainingByRequirement.get(identity);
      if(amount===0)continue;
      legacy.push({date:task.scheduleDate,name:task.text,taskId:task.batch_task_id,batchId:task.batch_id,requirementId:task.requirementId,processKey:task.processKey,generated:true,adaptive:true,hours:amount??0,unresolved:amount==null,assignments:amount==null?[]:[{employeeId:null,hours:amount}]});
    }
    const allocationsByRequirement = new Map();
    for (const entry of allocations) {
      const id = key(entry.snapshot_id,entry.requirement_id,'');
      allocationsByRequirement.set(id,(allocationsByRequirement.get(id)||0)+entry.minutes/60);
    }

    let scenario;
    if (hypothetical) {
      const day = date(hypothetical.date,false);
      if (!dates.includes(day)) throw fail('Choose a hypothetical date in this view.');
      const employeeId = hypothetical.employeeId;
      if (employeeId != null && !staff.people.some(person=>person.active && person.id===employeeId)) throw fail('Choose a current employee.');
      if (hypothetical.staffMode && !['add','replace','remove','adjust'].includes(hypothetical.staffMode)) throw fail('Choose a staffing change.');
      if (['replace','remove','adjust'].includes(hypothetical.staffMode) && !employeeId) throw fail('Choose an employee to change.');
      const intervals = hypothetical.staffMode && hypothetical.staffMode!=='remove' ? exception({mode:'replace',...hypothetical.intervals}) : null;
      const change = hypothetical.plannedChange ?? 0, explicit = hypothetical.scheduledCookHours ?? 0;
      if (typeof change !== 'number' || !Number.isFinite(change) || Math.abs(change)>100000 || (explicit!==0 && !hours(explicit))) {
        throw fail('Enter valid hypothetical labor hours.');
      }
      let forecast = null;
      if (hypothetical.cook?.versionId) forecast = await requirements.forecastPreview(hypothetical.cook.versionId,hypothetical.cook);
      if (explicit && !forecast) throw fail('Choose a hypothetical cook forecast before allocating its labor.');
      const downstream=hypothetical.downstream ?? [];
      if(!Array.isArray(downstream)||downstream.length>50||downstream.some(row=>!row || !dates.includes(row.date)||
        !hours(row.hours)||!forecast?.rows.some(requirement=>requirement.id===row.requirementId))) throw fail('Choose valid downstream work dates, requirements and hours.');
      if(downstream.length && explicit) throw fail('Choose detailed downstream allocations or a single total for the cook.');
      scenario = {day,employeeId,staffMode:hypothetical.staffMode,intervals,change,explicit,forecast,downstream,
        events:hypothetical.staffMode==='adjust' ? await eventsThrough(day) : null};
    }

    const results = dates.map((day,index)=>{
      const facility=staff.dates[index].facility;
      const warnings = new Set(), workers = staff.dates[index].employees.map(person=>({...person,assigned:0}));
      const whatIf = scenario?.day===day ? scenario : null;
      if (whatIf?.staffMode) {
        const existing = workers.findIndex(person=>person.id===whatIf.employeeId);
        if (whatIf.staffMode==='remove') workers.splice(existing,1);
        else if (whatIf.staffMode==='adjust') Object.assign(workers[existing],views(whatIf.events,whatIf.employeeId,day,whatIf.intervals,facility));
        else {
          const computed = sourcesFor(day,()=>null,date=>date===day ? whatIf.intervals : null,facility,location);
          if (whatIf.staffMode==='replace') Object.assign(workers[existing],computed);
          else workers.push({id:null,name:'Hypothetical employee',assigned:0,...computed});
        }
      }
      const map = new Map(workers.map(person=>[person.id,person]));
      const dayAllocations = allocations.filter(row=>row.work_date===day);
      const dayLegacy = legacy.filter(row=>row.date===day);
      const phases = {Cooking:0,Processing:0,Packaging:0,'Other or Unclassified':0},processHours={};
      let scheduledForecast=0, creditedForecast=0, scheduledLegacy=0, scheduledFacility=0, scheduled=0, assigned=0, unassigned=0, unresolved=false;
      const warn = message=>{warnings.add(message);unresolved=true;};
      function credit(amount,employeeId,phase,hasAssignment=employeeId!=null,processKey,facility=false) {
        if(processKey)processHours[processKey]=(processHours[processKey]||0)+amount;
        scheduled+=amount;
        if(!facility)phases[Object.hasOwn(phases,phase) ? phase : 'Other or Unclassified']+=amount;
        if (hasAssignment) {
          assigned+=amount;
          if (!employeeId || !map.has(employeeId)) warn('An assignment has no active or unambiguous employee identity.');
          else map.get(employeeId).assigned+=amount;
        } else unassigned+=amount;
      }
      const replacements = new Set();
      const creditedAllocations = [], creditedLegacy=[],creditedAllocationHours={};
      for (const entry of dayAllocations) {
        const planned = byBatch.get(entry.batch_id), amount = entry.minutes/60;
        const line = planned?.estimate?.rows.find(row=>row.id===entry.requirement_id);
        scheduledForecast+=amount;
        const replacedByCurrent = planned?.snapshotId && planned.snapshotId!==entry.snapshot_id &&
          dayAllocations.some(other=>other.batch_id===entry.batch_id && other.snapshot_id===planned.snapshotId);
        if (replacedByCurrent) warn('Multiple forecast versions allocate this batch on the same date. Older allocations are shown separately pending reconciliation.');
        else {
          creditedForecast += amount;
          credit(amount,entry.employee_id,line?.phase,entry.employee_id!=null,line?.processKey);
          creditedAllocations.push(entry.allocation_id);
          creditedAllocationHours[entry.allocation_id]=amount;
        }
        if (!planned || planned.stale || planned.snapshotId!==entry.snapshot_id) warn('Scheduled allocation references an unavailable, stale, or superseded forecast.');
        if (line?.laborSeconds == null) warn('An allocated requirement has incomplete forecast demand.');
        else if (allocationsByRequirement.get(key(entry.snapshot_id,entry.requirement_id,''))>line.laborSeconds/3600+1e-9) {
          warnings.add('Allocated hours exceed the approved forecast for ' + line.name + '.');
        }
        if (entry.legacy_task_id) {
          const matched = dayLegacy.filter(row=>row.taskId===entry.legacy_task_id && row.batchId===entry.batch_id);
          if (matched.length===1 && !matched[0].unresolved && Math.abs(matched[0].hours-amount)<1e-9) replacements.add(entry.legacy_task_id);
          else warn('A reviewed legacy match changed and needs reconciliation.');
        }
      }
      for (const entry of dayLegacy) {
        if(entry.planningAllocation){const task=adaptiveTasks.find(row=>row.batch_task_id===entry.taskId),remaining=remainingByRequirement.get(key(entry.batchId,entry.requirementId,''));if(task&&remaining!=null&&plannedLabor.total(task.plannedLaborAllocations)/3600>remaining+1e-8)warnings.add('Saved process labor dates exceed the current remaining estimate for '+entry.name+'. Review the allocation.');}
        if(entry.facility)scheduledFacility+=entry.hours;
        scheduledLegacy+=entry.hours;
        if (entry.unresolved) warn('Legacy planned hours lack an unambiguous allocation or exceed their plan.');
        if (replacements.has(entry.taskId)) continue;
        if (entry.generated) {
          if(!entry.processKey||allocations.some(row=>row.batch_id===entry.batchId&&row.requirement_id===entry.requirementId)){
            warn('Generated legacy work may duplicate forecast demand. Review its permanent task allocation.');
            continue;
          }
        }
        const standardPhase=entry.processKey?require('./standard-processes').PROCESSES.find(row=>row.key===entry.processKey)?.phase:null;
        for (const item of entry.assignments) credit(item.hours,item.employeeId,standardPhase,Boolean(item.name||item.employeeId),entry.processKey,entry.facility);
        creditedLegacy.push({name:entry.name,hours:entry.hours,batchId:entry.batchId,unresolved:entry.unresolved,facility:entry.facility===true});
      }

      const cooks = catalog.filter(row=>!excludedBatches.has(row.id)).filter(row=>(projectedCookDates.get(row.id)||row.date)===day);
      const authoritative = effectiveCalendar.filter(row=>row.schedule_date===day).flatMap(row=>batches(parseCalendar(row.tasks)));
      if (authoritative.some(entry=>!byBatch.has(entry.batch.batch_id))) warn('A cook has an unresolved batch identity or product mapping.');
      let generated=null, unallocated=null;
      for (const cook of cooks) {
        if(cook.legacyReference){warn('Legacy batch requires standardized transition before forecasting. Existing allocations remain booked.');continue;}
        if(cook.planningEstimate){const plan=cook.planningEstimate;if(plan.knownLaborSeconds!=null)generated=(generated??0)+plan.knownLaborSeconds/3600;if(plan.totalLaborSeconds==null&&!plan.full?.valid)warn('A scheduled cook has missing labor estimates.');for(const line of plan.rows){const identity=key(cook.id,line.id,''),remaining=remainingByRequirement.get(identity);if(remaining==null)continue;const task=adaptiveTasks.find(row=>row.batch_id===cook.id&&row.requirementId===line.id),booked=explicitAssignments.has(identity)?allocations.filter(row=>row.batch_id===cook.id&&row.requirement_id===line.id).reduce((sum,row)=>sum+row.minutes/60,0):plannedLabor.isExplicit(task)?plannedLabor.total(task.plannedLaborAllocations)/3600:task?.scheduleDate?remaining:0;unallocated=(unallocated??0)+Math.max(0,remaining-booked);}continue;}
        if (!cook.estimate) { warn('A scheduled cook has no saved forecast.'); continue; }
        if (cook.stale) { warn('A scheduled cook has a stale saved forecast.'); continue; }
        if (cook.estimate.knownLaborSeconds!=null) generated=(generated??0)+cook.estimate.knownLaborSeconds/3600;
        if (cook.estimate.totalLaborSeconds==null) warn('A scheduled cook has an incomplete forecast.');
        for (const row of cook.estimate.rows) if (row.laborSeconds!=null) {
          const remainder=Math.max(0,row.laborSeconds/3600-(allocationsByRequirement.get(key(cook.snapshotId,row.id,''))||0));
          unallocated=(unallocated??0)+remainder;
        }
      }
      for(const row of scenario?.downstream.filter(entry=>entry.date===day)||[]) {
        const line=scenario.forecast.rows.find(req=>req.id===row.requirementId);
        credit(row.hours,null,line.phase,false,line.processKey);
        if(line.laborSeconds==null) warn('This hypothetical downstream requirement has unknown forecast labor.');
        else if(scenario.downstream.filter(entry=>entry.requirementId===line.id).reduce((sum,entry)=>sum+entry.hours,0)>line.laborSeconds/3600) {
          warnings.add('Hypothetical downstream allocation exceeds the forecast for '+line.name+'.');
        }
      }
      if (whatIf) {
        if (whatIf.change + scheduled<0) throw fail('Hypothetical reduction exceeds known scheduled demand.');
        scheduled+=whatIf.change;
        credit(whatIf.explicit,null,null);
        if (whatIf.change) {
          if (whatIf.change>0) { phases['Other or Unclassified']+=whatIf.change; unassigned+=whatIf.change; }
          else {
            // A total-only reduction cannot identify whose assignment was removed.
            warn('The hypothetical reduction is not tied to a specific employee or phase.');
          }
        }
        if (whatIf.forecast) {
          const forecast=whatIf.forecast;
          if (forecast.knownLaborSeconds!=null) {
            const total=forecast.knownLaborSeconds/3600;
            generated=(generated??0)+total;
            const remainder=whatIf.downstream.length ? forecast.rows.filter(row=>row.laborSeconds!=null).reduce((sum,row)=>
              sum+Math.max(0,row.laborSeconds/3600-whatIf.downstream.filter(entry=>entry.requirementId===row.id).reduce((value,entry)=>value+entry.hours,0)),0)
              : Math.max(0,total-whatIf.explicit);
            unallocated=(unallocated??0)+remainder;
            if (whatIf.explicit>total) warnings.add('Hypothetical allocated hours exceed known forecast labor.');
          }
          if (forecast.totalLaborSeconds==null) warn('The hypothetical cook forecast is incomplete.');
        }
      }
      if (unallocated>1e-9) warn('Some generated forecast labor has no work date.');
      const known = workers.filter(person=>person.net!=null);
      const available = known.length ? known.reduce((sum,person)=>sum+person.net,0) : workers.length ? null : 0;
      if (known.length!==workers.length) warnings.add('Some employee availability is missing or conflicting.');
      for (const person of workers) {
        person.remaining=person.net==null ? null : person.net-person.assigned;
        person.overAllocated=person.remaining!=null && person.remaining < -1e-9;
      }
      const total = property=>!workers.length ? 0 : known.length && known.every(person=>person[property]!=null)
        ? known.reduce((sum,person)=>sum+person[property],0) : null;
      const capacity = compare(available,scheduled,known.length===workers.length,!unresolved);
      if(facility?.mode==='closed'&&(scheduled>0||cooks.length))warnings.add('Production is scheduled during a facility closure.');
      if(facility&&capacity.shortage>0)warnings.add('Scheduled production exceeds facility-adjusted capacity.');
      return {date:day,facility,employeeCount:known.filter(person=>person.gross>0).length,unconfigured:workers.filter(person=>!person.configured).length,
        gross:total('gross'),breaks:total('breaks'),commitments:total('commitments'),absences:total('absences'),
        driving:total('drivingHours'),scheduledWorking:total('scheduledWorking'),vault:total('vaultHours'),otherUnavailable:total('otherUnavailableHours'),
        available,scheduledForecast,creditedForecast,scheduledLegacy,scheduledFacility,scheduledProduction:scheduled-scheduledFacility,scheduled,assigned,unassigned,phases,processHours,generated,unallocated,workers,
        availabilityComplete:known.length===workers.length,demandComplete:!unresolved, warnings:[...warnings],capacity,
        scenarioChange:whatIf?.change ?? null,allocations:dayAllocations,legacy:dayLegacy,creditedAllocations,creditedAllocationHours,creditedLegacy,
        cooks:cooks.map(({estimate,...cook})=>({...cook,rateSources:[...new Set((estimate?.rows||[]).map(row=>row.rateProvenance?.label).filter(Boolean))]}))};
    });
    const complete=results.every(row=>row.capacity.complete);
    const available=results.some(row=>row.available!=null) ? results.reduce((sum,row)=>sum+(row.available??0),0) : null;
    const scheduled=results.reduce((sum,row)=>sum+row.scheduled,0);
    return { hypothetical:Boolean(scenario),days:results,
      weekly:{available,scheduled,scheduledFacility:results.reduce((sum,row)=>sum+row.scheduledFacility,0),scheduledProduction:results.reduce((sum,row)=>sum+row.scheduledProduction,0),complete,balance:complete ? available-scheduled : null,
        gross:results.every(row=>row.gross!=null)?results.reduce((sum,row)=>sum+row.gross,0):null,
        vault:results.every(row=>row.vault!=null)?results.reduce((sum,row)=>sum+row.vault,0):null,
        otherUnavailable:results.every(row=>row.otherUnavailable!=null)?results.reduce((sum,row)=>sum+row.otherUnavailable,0):null,
        unallocated:results.some(row=>row.unallocated!=null) ? results.reduce((sum,row)=>sum+(row.unallocated??0),0) : null} };
  }
  function register(app) {
    const route = (method,path,handler)=>app[method]('/admin/production-capacity'+path,async (req,res)=>{
      if (!requireAdmin(req,res)) return;
      res.set('Cache-Control','no-store');
      try { res.json(await handler(req)); }
      catch(error) {
        if (!error.status) console.error('Production capacity:',error.message);
        res.status(error.status || 500).json({message:error.status ? error.message : 'Availability or scheduled demand could not be retrieved or saved.'});
      }
    });
    route('get','/facility-overrides',async()=>({overrides:(await facilityRows()).map(row=>({...row,payload:json(row)}))}));
    route('get','/facility-overrides/:id/history',req=>allSql('SELECT * FROM production_facility_override_events WHERE location=? AND override_id=? ORDER BY revision',[location||'local',req.params.id]));
    route('post','/facility-overrides/preview',req=>facilityPreview(req.body||{}));
    route('post','/facility-overrides',req=>saveFacility(req.body||{}));
    route('get','/availability',req=>availability(req.query.from,req.query.to,true));
    route('post','/availability/preview',req=>setup(req.body || {}));
    route('post','/availability',req=>saveAvailability(req.body || {}));
    route('get','/dashboard',req=>dashboard(req.query.from,req.query.to));
    route('get','/calendar',async req=>{
      const result=await dashboard(req.query.from,req.query.to);
      return {days:result.days.map(({date,scheduled,available,capacity,facility,warnings})=>({date,scheduled,available,capacity,facility,warnings}))};
    });
    route('post','/preview',async req=>{
      const scenario=req.body?.scenario||{};
      if(scenario.cook?.versionId&&!(await requirements.find(scenario.cook.versionId)).config.standardized)
        throw fail('Choose a standardized profile for prospective production forecasting.',409);
      return dashboard(req.body?.from,req.body?.to,scenario);
    });
    route('get','/forecasts',demandCatalog);
    route('get','/allocations/:id/history',req=>{
      if (!uuid(req.params.id)) throw fail('Choose an allocation.');
      return allSql('SELECT * FROM production_capacity_allocations WHERE allocation_id=? ORDER BY revision DESC',[req.params.id]);
    });
    route('post','/allocations',async req=>{
      const body=req.body||{};
      if(!body.allocationId&&!body.cancelled){
        const batch=(await labor.choices(undefined,undefined,{includeCompleted:true,strictProduct:true})).batches.find(row=>row.id===body.batchId);
        if(!batch?.processPlan?.profileVersionId)throw fail('Review a standardized batch profile before creating new forecast allocations.',409);
      }
      return allocation(body);
    });
  }
  async function cancelReviewed(rows,reason,now,tx) {
    for (const row of rows) {
      await rescheduleGuard(row.batch_id,tx);
      await appendReschedule(row,null,reason,now,tx);
    }
  }
  async function appendReschedule(row,day,reason,now,tx) {
    await runSql(`INSERT INTO production_capacity_allocations
      (allocation_id,revision,batch_id,snapshot_id,requirement_id,work_date,minutes,employee_id,legacy_task_id,notes,cancelled,recorded_at)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`,
      [row.allocation_id,row.revision+1,row.batch_id,row.snapshot_id,row.requirement_id,day||row.work_date,row.minutes,row.employee_id,
        row.legacy_task_id,[row.notes,reason].filter(Boolean).join(' · '),day?0:1,now],tx);
  }
  return {initialize,register,availability,setup,saveAvailability,facilityPreview,saveFacility,facilityRows,allocation,dashboard,demandCatalog,
    allocationRows:tx=>allSql(currentAllocations,[],tx),cancelReviewed,appendReschedule};
};
module.exports.compare=compare;
module.exports.legacyAllocations=legacyAllocations;
