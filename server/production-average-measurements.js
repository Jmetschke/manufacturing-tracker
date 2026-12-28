const { createHash } = require('node:crypto');
const { uuid } = require('./production-identity');
const { centralDay } = require('./production-labor');
const { SOURCE, rateIdentity, compatibleRates } = require('./production-rate-resolution');

const positive = value => typeof value === 'number' && Number.isFinite(value) && value > 0;
const timestamp = value => typeof value === 'string' && Number.isFinite(Date.parse(value));
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const reject = reason => ({ eligible: false, reason });

// Local-only profile/scope fingerprint. Phase 2 will bind this to a separately
// reviewed shared process identity; local numeric identifiers never match peers.
function batchMeasurementScope(snapshot) {
  if (!snapshot?.profile_version_id || !Array.isArray(snapshot.estimate?.rows)) return null;
  const estimate = snapshot.estimate;
  const requirements = estimate.rows.map(row=>[row.id,row.phase,row.taskId,row.approvedRate?.mode,row.laborBasis,
    row.finishedOutputBasis,row.appliedConversions,row.fixedLaborSeconds>0]).sort((a,b)=>String(a[0]).localeCompare(String(b[0])));
  return digest([snapshot.profile_version_id,estimate.scheduledBasis,requirements,
    Object.entries(estimate.occurrences || {}).sort()]);
}

function laborEvidence(sessions, batchId, itemId, actual) {
  if (!Array.isArray(sessions) || !sessions.length) return null;
  const ids = new Set(), byEmployee = new Map();
  let milliseconds = 0;
  for (const session of sessions) {
    const { id, employee_id: employee, started_at: start, finished_at: end, active_ms: active } = session;
    if (!id || ids.has(id) || session.batch_id !== batchId || session.item_id !== itemId ||
        !Number.isSafeInteger(employee) || employee < 1 || session.status !== 'finished' ||
        !['none', 'corrected'].includes(session.review_status) ||
        !timestamp(start) || !timestamp(end) || !positive(active) || !Number.isSafeInteger(active) || active > Date.parse(end) - Date.parse(start) ||
        !Number.isSafeInteger(session.revision) || session.revision < 1) return null;
    ids.add(id);
    const intervals = byEmployee.get(employee) || [];
    if (intervals.some(([a,b]) => Date.parse(start) < b && Date.parse(end) > a)) return null;
    intervals.push([Date.parse(start), Date.parse(end)]);
    byEmployee.set(employee, intervals);
    milliseconds += active;
  }
  if (!positive(milliseconds) || milliseconds !== actual.finalized) return null;
  return milliseconds;
}

// Select only the current accepted output for one exact measurement scope.
// Multiple phases or task outputs must never become additional batch output.
function outputEvidence(output, batchId, itemId, taskId, basis) {
  if (!output?.available || !Array.isArray(output.history)) return null;
  const ids = new Set();
  for (const row of output.history) {
    if (!row.id || ids.has(row.id) || row.batch_id !== batchId || row.item_id !== itemId) return null;
    ids.add(row.id);
  }
  const superseded = new Set(output.history.map(row => row.supersedes_id).filter(Boolean));
  const scoped = output.history.filter(row => !superseded.has(row.id) &&
    ['accepted','rejected'].includes(row.kind) && (row.batch_task_id ?? null) === taskId &&
    (taskId !== null || !row.phase));
  if (new Set(scoped.map(row=>row.phase ?? null)).size > 1) return null;
  const seen = new Set();
  let quantity = 0;
  for (const row of scoped) {
    if (row.basis !== basis || typeof row.quantity !== 'number' || !Number.isFinite(row.quantity) || row.quantity < 0 ||
        !timestamp(row.effective_at) || !timestamp(row.recorded_at) ||
        !Number.isSafeInteger(row.revision) || row.revision < 1) return null;
    const key = JSON.stringify([row.kind, row.quantity, row.basis, row.effective_at.slice(0,10)]);
    if (seen.has(key)) return null;
    seen.add(key);
    if (row.kind === 'accepted') quantity += row.quantity;
  }
  return positive(quantity) ? { quantity, revisions: scoped.map(row => [row.id,row.revision,row.quantity,row.kind]).sort() } : null;
}

// Require complete, current, explicitly reviewed task attribution. The allocation
// intervals are subsets of the finalized sessions, never additional labor.
function taskLabor(entries, sessions, taskId, timingTaskId, generatedTaskIds) {
  if (!Array.isArray(entries) || !entries.length) return null;
  const sessionById = new Map(sessions.map(session => [session.id,session]));
  const coverage = new Map(), logIds = new Set(), audited = [];
  let selected = 0;
  for (const entry of entries) {
    if (!entry.reviewed || !entry.reviewId || !Number.isSafeInteger(entry.logId) || entry.logId < 1 ||
        logIds.has(entry.logId) || !Array.isArray(entry.allocations) || !entry.allocations.length) return null;
    logIds.add(entry.logId);
    for (const allocation of entry.allocations) {
      const session = sessionById.get(allocation.id);
      if (!session || !uuid(allocation.batch_task_id) || !generatedTaskIds.includes(allocation.batch_task_id) ||
          allocation.batch_id !== session.batch_id ||
          allocation.revision !== session.revision || allocation.status !== 'finished' ||
          allocation.review_status === 'pending' || !positive(allocation.active_ms) ||
          !Array.isArray(allocation.intervals) || !allocation.intervals.length) return null;
      const record = coverage.get(session.id) || { milliseconds: 0, intervals: [] };
      let milliseconds = 0;
      for (const interval of allocation.intervals) {
        if (!Array.isArray(interval) || interval.length!==2) return null;
        const [start,end] = interval;
        const a = Date.parse(start), b = Date.parse(end);
        if (!timestamp(start) || !timestamp(end) || b <= a || a < Date.parse(session.started_at) ||
            b > Date.parse(session.finished_at) || record.intervals.some(([from,to]) => a < to && b > from)) return null;
        record.intervals.push([a,b]);
        milliseconds += b-a;
      }
      if (milliseconds !== allocation.active_ms) return null;
      record.milliseconds += milliseconds;
      coverage.set(session.id, record);
      if (allocation.batch_task_id === taskId) {
        if (entry.taskId !== timingTaskId) return null;
        selected += milliseconds;
      }
      audited.push([entry.logId,entry.reviewId,allocation.id,allocation.revision,allocation.batch_task_id,milliseconds]);
    }
  }
  // No partial task attribution masquerading as a complete task labor sample.
  if (sessions.some(session => coverage.get(session.id)?.milliseconds !== session.active_ms) || !positive(selected)) return null;
  return { milliseconds: selected, revisions: audited.sort() };
}

function standardizedMeasurementScope(plan,basis){
  return digest([plan?.profileVersionId,plan?.processes.map(row=>[row.id,row.key,row.applicable]),basis]);
}
function standardizedEligibility(detail,sessions,hasCompetingLabor=false) {
  const {batch,progress,actual,output}=detail;
  const reasons=[];
  if(batch.processPlan?.transition)reasons.push('historical_transition_scope');
  if(!batch.processPlan||batch.duplicate||batch.missingCalendar||progress.schedule?.pending||progress.classification!=='completed'||!timestamp(progress.confirmed?.completedAt))reasons.push('unconfirmed_completion');
  const latest=new Map();
  for(const receipt of detail.checklistConfirmations||[])for(const entry of receipt.laborEntries||[])latest.set(entry.id,entry);
  const scope=standardizedMeasurementScope(batch.processPlan,output?.basis);
  const profile=detail.measurementProfile;
  const applicable=batch.requirements.filter(row=>row.processKey);
  if(!profile||profile.id!==batch.profileVersionId||profile.item_id!==batch.itemId||!profile.config?.processConfirmed||!profile.config?.batchBasis?.confirmed||
    profile.config.batchBasis.unit!==output?.basis||applicable.some(row=>!profile.requirements.some(req=>req.id===row.id&&req.processKey===row.processKey&&req.reviewed&&req.disposition==='included'&&require('./production-rate-catalog').requirementContract(profile.config,req).ready)))reasons.push('unconfirmed_production_scope');
  const fingerprint=digest(sessions);
  const allocation=detail.laborAllocation;
  if(allocation&&(allocation.remainingMs>0||allocation.stale||allocation.unreliable))reasons.push('unassigned_or_unresolved_recorded_labor');
  const measurements=applicable.map(row=>{
    const entry=latest.get(row.id);
    const valid=entry&&entry.scope===row.measurementScope&&entry.sessionFingerprint===fingerprint&&entry.basis==='person-hours'&&Number.isFinite(entry.seconds)&&entry.seconds>=0;
    const allocated=allocation?.rows.find(task=>task.id===row.id);
    const recorded=allocated?(allocated.directMs+allocated.allocatedMs)/1000:0;
    const seconds=valid&&entry.seconds>=recorded?entry.seconds:!valid&&entry?.seconds==null&&recorded>0?recorded:null;
    if(seconds==null)reasons.push('missing_or_unresolved_labor:'+row.processKey);
    if(row.status!=='completed')reasons.push('incomplete_process:'+row.processKey);
    return {id:row.id,key:row.processKey,name:row.name,seconds,directSeconds:(allocated?.directMs||0)/1000,allocatedSeconds:(allocated?.allocatedMs||0)/1000,manualAdditionalSeconds:seconds==null?0:Math.max(0,seconds-recorded)};
  });
  const recorded=sessions.length?laborEvidence(sessions,batch.id,batch.itemId,actual||{}):actual?.finalized>0?null:0;
  const seconds=measurements.every(row=>row.seconds!==null)?measurements.reduce((sum,row)=>sum+row.seconds,0):null;
  if(detail.evidenceWarning||actual?.open||actual?.pending||actual?.unlinked||hasCompetingLabor||recorded===null||seconds!==null&&seconds<recorded/1000)reasons.push('unresolved_labor_overlap_or_sessions');
  if(seconds===0)reasons.push('zero_total_labor');
  const measured=outputEvidence(output,batch.id,batch.itemId,null,output?.basis);
  if(!positive(Number(batch.quantity))||!output?.basis||output.planned!==Number(batch.quantity)||!measured||output.warnings?.some(w=>/different basis|Repeated output/i.test(w)))reasons.push('unresolved_quantity_or_output');
  return {eligible:reasons.length===0, reasons, measurements, seconds, scope, measured,
    evidenceRevision:digest([batch.id,scope,progress.confirmed?.completedAt,measurements,sessions,measured?.revisions,[...latest.values()]])};
}

function completedBatchSample({ location, identity, localItemId, localScope, requirementId = null, detail, sessions,
  reviewedAttributions = [], hasCompetingLabor = false }) {
  const key = rateIdentity(identity);
  if (!key || !['IL','NY'].includes(location) || !Number.isSafeInteger(localItemId) ||
      Boolean(key.taskKey) !== Boolean(requirementId)) return reject('invalid_rate_identity');
  if (key.basis==='per-occurrence') return reject('unverified_actual_occurrence_count');
  const { batch, progress, history, actual, output } = detail || {};
  if (!uuid(batch?.id) || batch.itemId !== localItemId || batch.duplicate || batch.missingCalendar ||
      progress?.batchId !== batch.id || progress.classification !== 'completed' || (!batch.processPlan&&!progress.finalizedComplete) ||
      (!batch.processPlan&&progress.scopeChanges) || progress.schedule?.pending || !timestamp(progress.confirmed?.completedAt) ||
      detail.evidenceWarning) return reject('unconfirmed_or_unreliable_batch');
  if(batch.processPlan){
    const assessment=standardizedEligibility(detail,sessions,hasCompetingLabor);
    if(!assessment.eligible)return reject(assessment.reasons[0]);
    if(localScope!==assessment.scope||!requirementId&&key.unit!==output.basis||
      key.batchSize&&(key.batchSize.quantity!==Number(batch.quantity)||key.batchSize.unit!==output.basis))return reject('incompatible_local_process_scope');
    const process=requirementId?assessment.measurements.find(row=>row.id===requirementId):null;
    let quantity=assessment.measured.quantity;
    if(requirementId){
      if(!process||!positive(process.seconds))return reject('unverified_process_measurement_basis');
      const req=detail.measurementProfile.requirements.find(row=>row.id===requirementId);
      const plan=batch.processPlan.processes.find(row=>row.id===requirementId);
      const contract=require('./production-rate-catalog').requirementContract(detail.measurementProfile.config,req);
      if(!contract.ready||contract.basis!==key.basis||contract.unit!==key.unit)return reject('unverified_process_measurement_basis');
      if(key.basis==='per-unit'){
        const values=require('./production-forecast').quantities(detail.measurementProfile.config,req,Number(batch.quantity));
        const taskOutput=outputEvidence(output,batch.id,batch.itemId,plan.batchTaskId,key.unit);
        if(!taskOutput||values.quantityIssues.length||values.outputIssues.length||values.laborQuantity!==values.finishedOutputQuantity||
          req.labor.setupSeconds>0||taskOutput.quantity!==values.finishedOutputQuantity)return reject('unverified_actual_process_quantity');
        quantity=taskOutput.quantity;
      }
    }
    return {eligible:true,identity:key,origin:location,localScope,batchId:batch.id,quantity,
      personSeconds:process?process.seconds:assessment.seconds,evidenceSources:{direct:(process?[process]:assessment.measurements).some(row=>row.directSeconds>0),allocated:(process?[process]:assessment.measurements).some(row=>row.allocatedSeconds>0),manual:(process?[process]:assessment.measurements).some(row=>row.manualAdditionalSeconds>0)},sessionCount:sessions.length,reviewedTaskLogCount:0,outputRecordCount:assessment.measured.revisions.length,
      completedDate:centralDay(new Date(progress.confirmed.completedAt)),evidenceRevision:assessment.evidenceRevision};
  }
  const snapshot = history?.[0];
  if (!snapshot || snapshot.reviewNeeded !== false || snapshot.id !== progress.currentForecast?.id ||
      !snapshot.estimate?.scheduledBasis || !positive(snapshot.estimate.scheduledQuantity)) return reject('unresolved_forecast_scope');
  if (!localScope || batchMeasurementScope(snapshot)!==localScope) return reject('incompatible_local_process_scope');
  if (key.batchSize && (key.batchSize.quantity !== snapshot.estimate.scheduledQuantity ||
      key.batchSize.unit !== snapshot.estimate.scheduledBasis)) return reject('incompatible_batch_size');
  if (actual?.open || actual?.pending || actual?.unlinked || hasCompetingLabor) return reject('unreliable_labor');
  const milliseconds = laborEvidence(sessions, batch.id, localItemId, actual || {});
  if (milliseconds === null) return reject('invalid_or_overlapping_labor');
  if (output?.basis !== snapshot.estimate.scheduledBasis || output?.planned !== snapshot.estimate.scheduledQuantity) {
    return reject('unconfirmed_output_basis');
  }
  const batchOutput = outputEvidence(output, batch.id, localItemId, null, output.basis);
  if (!batchOutput) return reject('invalid_or_missing_batch_output');

  let measured = batchOutput, personSeconds = milliseconds/1000, attribution = null;
  if (requirementId) {
    const row = snapshot.estimate.rows.find(line => line.id === requirementId);
    const requirement = batch.requirements.find(line => line.id === requirementId);
    const state = progress.requirements.find(line => line.id === requirementId);
    const link = requirement?.review?.outputLink;
    if (!row || !state?.comparable || state.status !== 'completed' || !uuid(link?.taskId) ||
        !batch.generatedTaskIds.includes(link.taskId) || !positive(link.factor) || !row.taskId) {
      return reject('unreviewed_requirement_output_mapping');
    }
    const taskOutput = outputEvidence(output, batch.id, localItemId, link.taskId, link.basis);
    if (!taskOutput) return reject('invalid_or_missing_task_output');
    if (key.basis === 'per-unit') {
      if (row.approvedRate?.mode !== 'seconds-per-unit' || row.fixedLaborSeconds !== 0 || row.laborBasis !== key.unit ||
          state.quantityEvidence?.source !== 'linked_output' || state.quantityEvidence.basis !== key.unit ||
          state.quantityEvidence.completed !== taskOutput.quantity * link.factor) return reject('incompatible_task_measurement_basis');
      measured = { ...taskOutput, quantity: taskOutput.quantity * link.factor };
    } else {
      if (!['fixed-batch','manual'].includes(row.approvedRate?.mode) || link.basis !== key.unit) {
        return reject('incompatible_task_measurement_basis');
      }
      measured = taskOutput;
    }
    attribution = taskLabor(reviewedAttributions, sessions, link.taskId, row.taskId, batch.generatedTaskIds);
    if (!attribution) return reject('incomplete_or_overlapping_task_attribution');
    personSeconds = attribution.milliseconds/1000;
  } else if (key.unit !== output.basis || (key.basis === 'per-unit' && !key.batchSize &&
      snapshot.estimate.rows.some(row => row.fixedLaborSeconds !== 0))) {
    return reject('incompatible_batch_measurement_basis');
  }
  const evidenceRevision = digest([batch.id,snapshot.id,snapshot.revision,progress.confirmed.completedAt,
    progress.requirements.map(row=>[row.id,row.completion,row.quantityEvidence]),
    sessions.map(row=>[row.id,row.revision,row.active_ms,row.started_at,row.finished_at]).sort(),
    batchOutput.revisions,measured.revisions,attribution?.revisions]);
  return { eligible: true, identity: key, origin: location, localScope, batchId: batch.id, quantity: measured.quantity,
    personSeconds, sessionCount: sessions.length, reviewedTaskLogCount: attribution ? new Set(attribution.revisions.map(row=>row[0])).size : 0,
    outputRecordCount: measured.revisions.length, completedDate: centralDay(new Date(progress.confirmed.completedAt)), evidenceRevision };
}

function aggregateCompletedBatches(samples, calculatedAt = new Date().toISOString()) {
  const eligible = samples.filter(sample=>sample.eligible);
  if (!eligible.length) return null;
  const first = eligible[0], ids = new Set();
  let quantity = 0, personSeconds = 0, sessionCount = 0, reviewedTaskLogCount = 0, outputRecordCount = 0;
  for (const sample of eligible) {
    if (sample.origin !== first.origin || sample.localScope !== first.localScope || !compatibleRates(first.identity,sample.identity) ||
        ids.has(sample.batchId) || !positive(sample.quantity) || !positive(sample.personSeconds)) {
      throw new Error('Completed-batch samples must be unique and have compatible local rate identities.');
    }
    ids.add(sample.batchId);
    quantity += sample.quantity;
    personSeconds += sample.personSeconds;
    sessionCount += sample.sessionCount;
    reviewedTaskLogCount += sample.reviewedTaskLogCount;
    outputRecordCount += sample.outputRecordCount;
  }
  if (!positive(quantity) || !positive(personSeconds)) throw new Error('Completed-batch totals exceed the supported range.');
  const dates = eligible.map(sample=>sample.completedDate).sort();
  const sample = { batchCount: ids.size, quantity, personSeconds, sessionCount, reviewedTaskLogCount,
    outputRecordCount, first: dates[0], last: dates.at(-1) };
  if(eligible.some(row=>row.evidenceSources))for(const source of ['direct','allocated','manual'])sample[source+'BatchCount']=eligible.filter(row=>row.evidenceSources?.[source]).length;
  const value = personSeconds/(first.identity.basis === 'per-batch' ? ids.size : quantity);
  if (!positive(value)) throw new Error('Completed-batch rate exceeds the supported range.');
  return { source: SOURCE.completed, origin: first.origin, identity: first.identity,
    value, sample, calculatedAt,
    evidenceRevision: digest(eligible.map(row=>[row.batchId,row.evidenceRevision]).sort()) };
}

// Read-only adapter for the existing production services. No routes, scheduled
// work, schema changes, or current consumer changes are needed for Phase 1.
function createCompletedBatchAverages({ allSql, outstanding, evidence, clock = () => new Date() }) {
  return async function calculate({ location, identity, localItemId, localScope, requirementId = null, batchIds }) {
    if (!rateIdentity(identity) || !['IL','NY'].includes(location) || !Number.isSafeInteger(localItemId) ||
        localItemId < 1 || !/^[a-f0-9]{64}$/.test(localScope || '') ||
        Boolean(identity.taskKey) !== Boolean(requirementId)) throw new Error('Choose a valid local rate mapping.');
    const ids = batchIds ?? (await allSql('SELECT DISTINCT batch_id FROM production_forecast_snapshots WHERE item_id=? ORDER BY batch_id',[localItemId])).map(row=>row.batch_id);
    const results = [];
    for (const batchId of new Set(ids)) {
      if (!uuid(batchId)) { results.push(reject('invalid_batch_identity')); continue; }
      let detail;
      try { detail = await outstanding.details(batchId); }
      catch (error) {
        if (error.status !== 404) throw error;
        results.push(reject('missing_batch'));
        continue;
      }
      if (detail.batch.itemId !== localItemId) { results.push(reject('unmatched_local_product')); continue; }
      const sessionTable=detail.laborAllocation?'production_labor_effective_sessions':'production_labor_sessions';
      const sessions = await allSql('SELECT * FROM '+sessionTable+' WHERE batch_id=? ORDER BY id',[batchId]);
      const overlaps = await allSql(`SELECT 1 FROM ${sessionTable} s JOIN production_labor_sessions other
        ON s.employee_id=other.employee_id AND s.id<>other.id
        AND julianday(other.started_at)<julianday(s.finished_at)
        AND (other.finished_at IS NULL OR julianday(other.finished_at)>julianday(s.started_at))
        WHERE s.batch_id=? LIMIT 1`,[batchId]);
      const reviewedAttributions = requirementId ? await evidence.reviewedBatchAttributions(batchId) : [];
      results.push(completedBatchSample({ location,identity,localItemId,localScope,requirementId,detail,sessions,reviewedAttributions,
        hasCompetingLabor: overlaps.length>0 }));
    }
    return { rate: aggregateCompletedBatches(results,clock().toISOString()),
      excluded: results.filter(result=>!result.eligible).map(result=>result.reason) };
  };
}

module.exports = { standardizedMeasurementScope, standardizedEligibility, batchMeasurementScope, completedBatchSample, aggregateCompletedBatches, createCompletedBatchAverages };
