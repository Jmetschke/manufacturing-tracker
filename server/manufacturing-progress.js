// All labor quantities in this service use person-seconds.
const finite = value => typeof value === 'number' && Number.isFinite(value) && value >= 0;
const {createHash}=require('node:crypto');
const measurementScope=line=>line.processScope||createHash('sha256').update(JSON.stringify([
  line.id,line.phase,line.taskId,line.laborBasis,line.laborQuantity,line.finishedOutputBasis,line.finishedOutputQuantity,
  line.approvedRate?.mode,line.appliedConversions
])).digest('hex');
const estimateScope=estimate=>JSON.stringify([estimate.scheduledBasis,estimate.scheduledQuantity,
  [...estimate.rows].map(measurementScope).sort(),(estimate.pending||[]).map(row=>row.id).sort()]);
const excluded = new Set(['cancelled', 'not_applicable']);

function workRemaining(line, state, quantity, comparable) {
  const planned = line.laborSeconds;
  const evidence = state.review || {};
  const rework = finite(evidence.reworkSeconds) ? evidence.reworkSeconds : 0;
  const result=(seconds,minimum,source,uncertain=false,conflict=false)=>({
    seconds:seconds===null?null:seconds+rework,minimum:minimum===null?null:minimum+rework,source,uncertain,conflict,reworkSeconds:rework
  });
  if (!comparable) return result(null,null,'scope_requires_review',true);
  if (excluded.has(state.status)) return result(null,null,state.status,true);
  const verified = quantity?.confirmed === true && finite(quantity.completed) &&
    quantity.basis === line.laborBasis && finite(line.laborQuantity) && line.laborQuantity > 0;
  const fractionFromQuantity=verified ? Math.min(1,quantity.completed/line.laborQuantity):null;
  if (state.status === 'completed') {
    return result(0,0,'confirmed_completion',false,verified&&fractionFromQuantity<1);
  }
  if (state.status === 'closed' || !finite(planned)) return result(null,null,
    state.status === 'closed' ? 'administrative_closure' : 'estimate_missing',true);
  const approximate=[0,25,50,75].includes(state.progress)?state.progress/100:null;
  // Approximate values are quarter steps. A discrepancy of over half a step needs review.
  if (verified && approximate!==null && Math.abs(approximate-fractionFromQuantity)>0.125 ||
      state.status==='not_started' && (approximate>0 || verified && quantity.completed>0 || evidence.setupComplete===true)) {
    return result(null,null,'conflicting_evidence',true,true);
  }
  if (state.status==='not_started') return result(planned,planned,'confirmed_not_started');
  if (finite(evidence.reviewedRemainingSeconds))return result(evidence.reviewedRemainingSeconds,evidence.reviewedRemainingSeconds,'reviewed_remaining_labor');
  if (line.laborBasis==='occurrence') {
    if (verified && Number.isInteger(quantity.completed)) {
      const seconds=planned*(1-fractionFromQuantity);
      return result(seconds,seconds,'reviewed_occurrences');
    }
    return result(planned,0,'occurrences_unconfirmed',true);
  }
  const fraction=approximate??fractionFromQuantity;
  const variable=finite(line.variableLaborSeconds)?Math.min(planned,line.variableLaborSeconds):0;
  const fixed=planned-variable;
  if (fraction===null) return result(variable>0&&evidence.setupComplete===true?variable:planned,
    fixed&&evidence.setupComplete===true?0:null,'unfinished_requirement_forecast',true);
  if (line.approvedRate?.mode==='manual' || variable===0) return result(planned,0,'fixed_work_unconfirmed',true);
  const variableRemaining=variable*(1-fraction);
  const setupRemaining=evidence.setupComplete===true?0:fixed;
  const uncertain=fixed>0&&evidence.setupComplete==null;
  return result(variableRemaining+setupRemaining,uncertain?variableRemaining:variableRemaining+setupRemaining,
    approximate!==null?'reported_approximate_progress':'reviewed_labor_quantity',uncertain);
}

function sequence(rows, states) {
  const lookup = new Map(rows.map(row => [row.id, row]));
  const prerequisites = new Map(rows.map(row => [row.id, new Set((states.get(row.id)?.review?.dependencies || []).map(dep => dep.id))]));
  if ([...prerequisites.values()].some(ids => [...ids].some(id => !lookup.has(id)))) return null;
  const ordered = [];
  const candidates = new Set(lookup.keys());
  while (candidates.size) {
    const ready = [...candidates].filter(id => [...prerequisites.get(id)].every(dep => !candidates.has(dep)));
    if (ready.length !== 1) return null;
    const id = ready[0];
    candidates.delete(id);
    ordered.push(lookup.get(id));
  }
  return ordered;
}

function calculateManufacturingProgress({batch,snapshots=[],actual,laborAllocation,output,attribution,reviewedQuantities={},schedule=[],today=batch.cookDate}) {
  const ordered=[...snapshots].sort((a,b)=>b.revision-a.revision);
  const original=ordered.at(-1);
  const current=(batch.legacyAssignmentsArchived||batch.archivedAssignmentCount)&&!batch.processPlan?null:ordered.find(snapshot=>snapshot.reviewNeeded===false&&(!batch.processPlan?.transition?.bulk||snapshot.profile_version_id===batch.processPlan.profileVersionId&&snapshot.estimate.rows.every(row=>row.processKey)));
  const states=new Map(batch.requirements.map(row=>[row.id,row]));
  const baseline=new Map((original?.estimate.rows||[]).map(line=>[line.id,line]));
  const rows=current?.estimate.rows||(batch.processPlan?batch.requirements.filter(row=>row.processKey).map(row=>({id:row.id,name:row.name,phase:row.phase,processKey:row.processKey,processScope:row.measurementScope,laborSeconds:null})):[]);
  const planningRows=new Map((batch.planningEstimate?.rows||[]).map(row=>[row.id,row]));
  const fullLabor=batch.planningEstimate?.full;
  const recordedActualSeconds=finite(actual?.finalized)?actual.finalized/1000:null;
  const reviewedRows=new Map((laborAllocation?.rows||[]).map(row=>[row.id,row]));
  const supplemental=[...reviewedRows.values()].filter(row=>finite(row.manualAdditionalMs));
  // Inclusive reviewed totals are not additional employee time. The allocation
  // model only exposes a supplemental amount after the recorded pool is resolved.
  const reviewedAdditionalSeconds=supplemental.length?supplemental.reduce((sum,row)=>sum+row.manualAdditionalMs,0)/1000:null;
  const actualSeconds=recordedActualSeconds===null&&reviewedAdditionalSeconds===null?null:(recordedActualSeconds??0)+(reviewedAdditionalSeconds??0);
  const unresolvedReview=[...reviewedRows.values()].some(row=>finite(row.reviewedTotalMs)&&!finite(row.manualAdditionalMs));
  const manualCoverageComplete=!unresolvedReview&&(reviewedAdditionalSeconds===null||batch.requirements.filter(row=>row.processKey&&!excluded.has(row.status)).every(row=>{
    const evidence=reviewedRows.get(row.id);
    return finite(evidence?.reviewedTotalMs)||(evidence?.directMs||0)+(evidence?.allocatedMs||0)>0;
  }));
  const provisionalSeconds=finite(actual?.provisional)?actual.provisional/1000:null;
  const pendingSchedule=schedule.some(row=>row.status==='pending');
  const warnings=[];
  if (!current) warnings.push(ordered.length?'Saved forecasts require scope review.':'No applicable saved forecast.');
  if (current && current!==ordered[0]) warnings.push('A newer saved forecast requires review.');
  if (pendingSchedule) warnings.push('Rescheduling is pending. Current allocation dates are provisional.');
  if (actualSeconds===null) warnings.push('No finalized batch labor is available.');
  if(reviewedAdditionalSeconds!==null&&!manualCoverageComplete)warnings.push('Known actual labor includes reviewed person-hours; some process labor remains unknown.');
  if(unresolvedReview)warnings.push('Reviewed process labor is stored. Resolve employee labor allocations before adding it to batch actual labor.');
  if (actual?.pending || actual?.open || actual?.unlinked) warnings.push('Open, pending-review, and unlinked labor are excluded from finalized totals.');
  if (output?.groups?.some(group=>group.rejected>0)) warnings.push('Rejected output was recorded. Review whether additional rework labor is needed.');
  const taskCounts=new Map();
  for(const line of rows) if(line.taskId!=null)taskCounts.set(line.taskId,(taskCounts.get(line.taskId)||0)+1);
  const phaseCounts=new Map();
  for(const line of rows)phaseCounts.set(line.phase,(phaseCounts.get(line.phase)||0)+1);
  const resultRows=rows.map(line=>{
    const state=states.get(line.id)||{};
    const scope=measurementScope(line);
    const different=baseline.has(line.id)&&measurementScope(baseline.get(line.id))!==scope;
    const recordedScope=state.review?.measurementScope;
    const comparable=recordedScope ? recordedScope===scope : !different;
    const active=planningRows.get(line.id);
    let remaining=workRemaining(active?.laborSeconds!=null||active?.adaptiveMissing?active:line,state,reviewedQuantities[line.id]??state.review?.quantityEvidence,comparable);
    const completionUnconfirmed=fullLabor?.valid&&state.processKey&&state.status!=='completed'&&!excluded.has(state.status)&&state.status!=='closed';
    if(completionUnconfirmed){const seconds=(fullLabor.remaining?.[state.processKey]||0)*3600+(state.review?.reworkSeconds||0);remaining={seconds,minimum:seconds,source:'full_labor_recorded_completion_unconfirmed',uncertain:false,conflict:false,reworkSeconds:state.review?.reworkSeconds||0};}
    const allocations=state.allocations||[];
    const prerequisites=(state.review?.dependencies||[]).map(dependency=>{
      const prior=states.get(dependency.id);
      const readyAt=prior?.completion?.completedAt&&dependency.waitHours>0?
        new Date(Date.parse(prior.completion.completedAt)+dependency.waitHours*3600000).toISOString():null;
      return {name:prior?.name||dependency.id,complete:prior?.status==='completed',waitHours:dependency.waitHours,readyAt};
    });
    const compatible=allocations.filter(row=>row.work_date>=today&&row.snapshot_id===current?.id);
    const futureSeconds=compatible.reduce((sum,row)=>sum+row.minutes*60,0);
    const allocationComparable=!pendingSchedule&&!allocations.some(row=>row.work_date>=today&&row.snapshot_id!==current?.id);
    const comparableRemaining=allocationComparable && !remaining.uncertain && !remaining.conflict ? remaining.seconds : null;
    const attributed=taskCounts.get(line.taskId)===1?attribution?.tasks?.[line.taskId]:null;
    const phaseSeconds=phaseCounts.get(line.phase)===1&&finite(attribution?.phase?.[line.phase?.toLowerCase()])?
      attribution.phase[line.phase.toLowerCase()]/1000:null;
    if(remaining.conflict)warnings.push(line.name+' has conflicting progress evidence.');
    if(!comparable)warnings.push(line.name+' has progress evidence from another forecast scope.');
    return {id:line.id,name:line.name,phase:line.phase,status:state.status||'unresolved',progress:state.progress??null,
      completion:state.completion??null,progressSource:state.review?.progressSource??(state.review?'administrative_review':null),
      progressAt:state.review?.recordedAt??null,overdue:!pendingSchedule&&Boolean(state.overdue),comparable,
      issues:active?.issues||line.issues||[],approvedSeconds:finite(line.laborSeconds)?line.laborSeconds:null,planningSeconds:active?.laborSeconds??line.laborSeconds??null,rateProvenance:active?.rateProvenance??line.rateProvenance??null,completionUnconfirmed:Boolean(completionUnconfirmed),
      attributedSeconds:finite(attributed)?attributed/1000:null,phaseSeconds,reviewedLaborSeconds:finite(reviewedRows.get(line.id)?.reviewedTotalMs)?reviewedRows.get(line.id).reviewedTotalMs/1000:null,waitingSeconds:line.waitingSeconds??null,
      remaining,prerequisites,allocations,futureSeconds,coveredSeconds:comparableRemaining===null?null:Math.min(comparableRemaining,futureSeconds),quantityEvidence:reviewedQuantities[line.id]??state.review?.quantityEvidence??null,
      gapSeconds:comparableRemaining===null?null:Math.max(0,comparableRemaining-futureSeconds),
      excessAllocationSeconds:comparableRemaining===null?null:Math.max(0,futureSeconds-comparableRemaining)};
  });
  const scopeChanges=resultRows.some(row=>excluded.has(row.status)||!row.comparable);
  if (scopeChanges) warnings.push('The saved forecast still includes scope requiring reconciliation.');
  const applicablePending=current?.estimate.pending||[];
  const completeForecast=Boolean(current&&rows.length&&!resultRows.some(row=>row.approvedSeconds===null)&&!applicablePending.length);
  if(current&&!completeForecast)warnings.push('The current forecast is incomplete. Known labor is a subtotal.');
  const approved=completeForecast?resultRows.reduce((sum,row)=>sum+row.approvedSeconds,0):null;
  const knownApproved=resultRows.filter(row=>row.approvedSeconds!==null);
  const confirmedRows=resultRows.filter(row=>row.comparable&&row.status==='completed');
  const confirmed=confirmedRows.reduce((sum,row)=>sum+(row.approvedSeconds??0),0);
  const knownRemaining=resultRows.filter(row=>row.remaining.seconds!==null);
  const unknownRemaining=resultRows.filter(row=>row.remaining.uncertain||row.remaining.conflict||row.remaining.seconds===null).map(row=>row.id)
    .concat(applicablePending.map(row=>row.id));
  const chain=completeForecast&&!scopeChanges?sequence(rows,states):null;
  if (rows.length&&!chain) warnings.push('Parallel, overlapping, or unresolved dependencies prevent a single batch-labor sequence.');
  if (unknownRemaining.length) warnings.push('Remaining labor is uncertain. The planning scenario includes the full estimate for unfinished work with unknown progress.');
  let cumulative=0;
  const milestones=(chain||rows).map(line=>{
    const row=resultRows.find(record=>record.id===line.id);
    const startsAt=chain?cumulative:null;
    if(chain)cumulative+=line.laborSeconds;
    const endsAt=chain?cumulative:null;
    const evidenceSeconds=chain?actualSeconds:row.reviewedLaborSeconds??row.attributedSeconds??row.phaseSeconds;
    const threshold=chain?endsAt:row.approvedSeconds;
    const reached=evidenceSeconds===null||threshold===null?null:evidenceSeconds>=threshold;
    const expectedState=threshold===null||!completeForecast&&evidenceSeconds===null?'insufficient_forecast':evidenceSeconds===null?'uncertain':
      reached?'reached':chain&&evidenceSeconds<=startsAt||evidenceSeconds===0?'not_reached':'in_progress';
    return {id:line.id,expectedAtSeconds:endsAt,reached,expectedState,confirmed:row.status==='completed',
      source:chain?'reviewed_sequence':row.reviewedLaborSeconds!==null?'reviewed_process_labor':row.attributedSeconds!==null?'attributed_task_labor':row.phaseSeconds!==null?'single_requirement_phase_labor':null,
      needsConfirmation:reached===true&&row.status!=='completed',
      exceededWithoutConfirmation:reached===true&&row.status!=='completed'&&evidenceSeconds>threshold};
  });
  const sameScope=Boolean(current&&original&&estimateScope(current.estimate)===estimateScope(original.estimate));
  const standardRows=batch.processPlan?batch.requirements.filter(row=>row.processKey):null;
  const operationalMilestones=standardRows||confirmedRows;
  const operationallyComplete=Boolean((standardRows?standardRows.length&&standardRows.every(row=>row.status==='completed'&&!(row.review?.reworkSeconds>0)):
    (batch.legacyDone||completeForecast&&!scopeChanges&&rows.length&&confirmedRows.length===rows.length)&&!resultRows.some(row=>row.remaining.reworkSeconds>0||row.remaining.conflict))&&
    batch.review?.status!=='closed'&&!pendingSchedule&&!batch.duplicate);
  const knownSum=knownRemaining.reduce((sum,row)=>sum+row.remaining.seconds,0);
  const supported=knownRemaining.filter(row=>!row.remaining.uncertain);
  const supportedSeconds=supported.length?supported.reduce((sum,row)=>sum+row.remaining.seconds,0):null;
  const reliable=completeForecast&&!scopeChanges&&!unknownRemaining.length;
  const finalizedComplete=completeForecast&&operationallyComplete&&manualCoverageComplete&&actualSeconds!==null&&!actual?.open&&!actual?.pending&&!actual?.unlinked;
  const projection=reliable&&manualCoverageComplete&&actualSeconds!==null&&!actual?.pending&&!actual?.open&&!actual?.unlinked?actualSeconds+knownSum:null;
  const approvedTotal=snapshot=>finite(snapshot?.estimate.totalLaborSeconds)?snapshot.estimate.totalLaborSeconds:null;
  const originalSeconds=approvedTotal(original);
  const overdue=batch.requirements.filter(row=>row.overdue&&row.status!=='completed'&&!excluded.has(row.status)).map(row=>row.id);
  const completedAt=operationallyComplete&&operationalMilestones.length&&operationalMilestones.every(row=>row.completion?.completedAt)?
    operationalMilestones.map(row=>row.completion.completedAt).sort().at(-1):null;
  const legacyComplete=Boolean(batch.legacyDone&&operationallyComplete);
  return {
    batchId:batch.id,product:batch.name,itemId:batch.itemId,brand:batch.brand,
    originalForecast:original?{id:original.id,revision:original.revision,seconds:originalSeconds}:null,
    currentForecast:current?{id:current.id,revision:current.revision,profileVersionId:current.profile_version_id,
      version:current.estimate.version,seconds:approved,knownSeconds:knownApproved.length?knownApproved.reduce((sum,row)=>sum+row.approvedSeconds,0):null,scope:estimateScope(current.estimate)}:null,
    schedule:{originalCookDate:schedule.filter(row=>row.status==='done').at(0)?.source||original?.batch?.date||batch.cookDate,
      cookDate:pendingSchedule?null:batch.cookDate,observedCookDate:batch.cookDate,pending:pendingSchedule,
      overdueCook:!pendingSchedule&&batch.cookDate<today&&rows.some(line=>line.phase==='Cooking'&&
        !states.get(line.id)?.allocations?.length&&['ready','not_started'].includes(states.get(line.id)?.status)),
      history:schedule},
    requirements:resultRows,confirmed:{count:confirmedRows.length,eligibleCount:rows.length,completedAt,
      knownLaborSeconds:knownApproved.length?confirmed:null,laborFraction:approved>0&&!scopeChanges?confirmed/approved:null},
    expected:{actualSeconds,recordedActualSeconds,reviewedAdditionalSeconds,provisionalSeconds,laborFraction:approved>0&&actualSeconds!==null&&!scopeChanges?actualSeconds/approved:null,milestones},
    remaining:{seconds:legacyComplete?0:reliable?knownSum:null,knownSeconds:legacyComplete?0:knownRemaining.length?knownSum:null,supportedSeconds,complete:reliable||legacyComplete,
      fullUnfinishedSeconds:knownApproved.length?knownApproved.filter(row=>row.status!=='completed').reduce((sum,row)=>sum+row.approvedSeconds,0):null,
      minimumKnownSeconds:knownRemaining.some(row=>row.remaining.minimum!==null)?
        knownRemaining.reduce((sum,row)=>sum+(row.remaining.minimum??0),0):null,unresolvedRequirementIds:unknownRemaining},
    variance:{actualOverApprovedSeconds:approved!==null&&actualSeconds!==null&&!scopeChanges?Math.max(0,actualSeconds-approved):null,
      beyondConfirmedSeconds:actualSeconds!==null&&knownApproved.length?Math.max(0,actualSeconds-confirmed):null,
      overdueRequirementIds:pendingSchedule?[]:overdue,projection,
      projectedVariance:projection!==null&&approved!==null?projection-approved:null,
      finalizedOriginalVariance:finalizedComplete&&sameScope&&originalSeconds!==null?actualSeconds-originalSeconds:null,
      finalizedRevisedVariance:finalizedComplete?actualSeconds-approved:null,
      finalizedOriginalFraction:finalizedComplete&&sameScope&&originalSeconds>0?(actualSeconds-originalSeconds)/originalSeconds:null,
      finalizedRevisedFraction:finalizedComplete&&approved>0?(actualSeconds-approved)/approved:null},
    classification:batch.legacyAssignmentsArchived?'historical_archive':operationallyComplete?'completed':batch.closed?'administrative_or_unresolved_closure':'active',
    finalizedComplete,scopeChanges,
    evidence:{open:actual?.open??null,pending:actual?.pending??null,unlinked:actual?.unlinked??null,
      attributedDetail:attribution??null,output:output?.groups??[]},
    warnings
  };
}

module.exports={calculateManufacturingProgress,measurementScope};
