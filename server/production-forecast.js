const { amount, calculated, fail, pieceBasis, validatePieceLabor, variable, retiredStandardRate } = require('./production-requirement-config');
const {processScope}=require('./standard-processes');
const ENGINE_VERSION = '3';

function quantities(profile, requirement, scheduled) {
  const { batchBasis } = profile;
  const { taskBasis, timingBasis, outputBasis, outputConversion } = requirement;
  const result = {
    scheduledQuantity: scheduled, scheduledBasis: batchBasis.confirmed ? batchBasis.unit : null,
    taskQuantity: null, taskBasis: taskBasis.confirmed ? taskBasis.unit : null,
    handledPieces: null, timingQuantity: null, laborQuantity: null, laborBasis: null,
    finishedOutputQuantity: null, finishedOutputBasis: outputBasis.confirmed ? outputBasis.unit : null,
    outputConversion: outputConversion || null, packagingMaterials: [], quantityIssues: [], outputIssues: []
  };
  function attempt(issues, label, operation) {
    try { return operation(); }
    catch (error) {
      if (!error.status) throw error;
      issues.push(label + ': ' + error.message);
      return null;
    }
  }
  const transform = (rule, quantity, source, target, timing = false) => {
    if (quantity == null && rule?.method !== 'fixed') throw fail('The input quantity is unresolved.');
    return calculated(rule, quantity, source, target, timing);
  };
  result.taskQuantity = attempt(result.quantityIssues, 'Task work', () =>
    transform(requirement.scheduleConversion, scheduled, batchBasis, taskBasis));
  if (requirement.handledConversion) {
    result.handledPieces = attempt(result.quantityIssues, 'Individual pieces handled', () =>
      transform(requirement.handledConversion, scheduled, batchBasis, pieceBasis));
  } else if (requirement.handledPieceLabor && batchBasis.confirmed && batchBasis.unit === 'piece') {
    result.handledPieces = scheduled;
  } else if (taskBasis.confirmed && taskBasis.unit === 'piece') {
    result.handledPieces = result.taskQuantity;
  }

  if (variable(requirement.labor.method)) {
    result.timingQuantity = attempt(result.quantityIssues, 'Labor quantity', () => {
      if (requirement.handledPieceLabor) {
        validatePieceLabor(profile, requirement);
        if (result.handledPieces == null) throw fail('Confirm the individual pieces handled.');
        return result.handledPieces;
      }
      if (!timingBasis.confirmed || !taskBasis.confirmed) throw fail('Confirm the work and historical rate bases.');
      if (!requirement.timingConversion && timingBasis.unit === taskBasis.unit) {
        if (result.taskQuantity == null) throw fail('Task work quantity is unresolved.');
        return result.taskQuantity;
      }
      return transform(requirement.timingConversion, result.taskQuantity, taskBasis, timingBasis, true);
    });
    result.laborQuantity = result.timingQuantity;
    if (result.laborQuantity != null) result.laborBasis = timingBasis.unit;
  }

  if (outputConversion) {
    const handled = requirement.outputSource === 'handled';
    result.finishedOutputQuantity = attempt(result.outputIssues, 'Finished output', () =>
      transform(outputConversion, handled ? result.handledPieces : result.taskQuantity,
        handled ? pieceBasis : taskBasis, outputBasis));
  }
  for (const material of requirement.packagingMaterials || []) {
    const quantity = attempt(result.outputIssues, material.name, () =>
      transform(material.conversion, result.finishedOutputQuantity, outputBasis, material.basis));
    result.packagingMaterials.push({ name: material.name, quantity, basis: material.basis.confirmed ? material.basis.unit : null });
  }
  return result;
}

function estimateRequirement(profile, requirement, scheduled, occurrences = 1, operationalIssue = null) {
  const quantity = amount(scheduled, { optional: true });
  const count = amount(occurrences);
  if (!Number.isSafeInteger(count)) throw fail('Enter a whole occurrence count.');
  const values = quantities(profile, requirement, quantity);
  const { approval, labor } = requirement;
  const issues = [...values.quantityIssues];
  let laborSeconds = null,mappedContributions=null;
  if (operationalIssue) {
    values.laborQuantity = null;
    values.laborBasis = null;
    issues.push(operationalIssue);
  } else if(retiredStandardRate(profile,approval)||retiredStandardRate(profile,{source:requirement.rateProvenance?.originSource})){
    issues.push('Legacy historical timing is retained for reference only. Enter a manual estimate or use verified standardized labor.');
  } else if(profile.standardized&&requirement.adaptiveRate&&batchAdaptiveCompatible(profile,quantity)){
    const rate=requirement.adaptiveRate;
    laborSeconds=rate.fixedSeconds+rate.secondsPerUnit*quantity;
    values.laborQuantity=quantity;values.laborBasis=profile.batchBasis.unit;
  } else if (!approval || !Number.isFinite(approval.seconds) || approval.seconds <= 0) {
    issues.push('No approved rate or fixed labor estimate.');
  } else if(approval.source==='mapped'){
    try{
      const mapped=require('./production-historical-mapping').mappedLabor(approval,quantity,profile.batchBasis);
      if(mapped){laborSeconds=mapped.seconds;mappedContributions=mapped.contributions;values.laborQuantity=1;values.laborBasis='batch';}
      else issues.push('Mapped historical labor quantity is unresolved.');
    }catch(error){issues.push(error.message);}
  } else if (variable(labor.method)) {
    if (approval.basis !== requirement.timingBasis.unit || approval.mode !== 'seconds-per-unit') {
      issues.push('The approved rate basis is incompatible with the historical timing basis.');
    } else if (values.laborQuantity != null) {
      laborSeconds = values.laborQuantity * approval.seconds + (labor.setupSeconds || 0);
    }
  } else if (['fixed-batch','fixed-occurrence','manual'].includes(labor.method) && approval.mode === labor.method) {
    values.laborQuantity = labor.method === 'fixed-occurrence' ? count : 1;
    values.laborBasis = labor.method === 'fixed-occurrence' ? 'occurrence' : 'batch';
    laborSeconds = approval.seconds * values.laborQuantity;
  } else {
    issues.push('The approved rate is incompatible with the labor method.');
  }
  if (laborSeconds != null && !Number.isFinite(laborSeconds)) {
    issues.push('Estimated labor exceeds the supported numeric range.');
    laborSeconds = null;
  }
  const fixedLaborSeconds = laborSeconds == null ? null : requirement.adaptiveRate&&profile.standardized?requirement.adaptiveRate.fixedSeconds:variable(labor.method) ? (labor.setupSeconds || 0) : laborSeconds;
  return { ...values, laborSeconds, personHours: laborSeconds == null ? null : laborSeconds / 3600,
    fixedLaborSeconds, variableLaborSeconds:laborSeconds == null ? null : laborSeconds - fixedLaborSeconds,
    appliedConversions:{ scheduled:requirement.scheduleConversion, handled:requirement.handledConversion,
      historical:requirement.timingConversion, finished:requirement.outputConversion },
    approvedRate: requirement.adaptiveRate&&profile.standardized&&laborSeconds!=null?{source:requirement.adaptiveRate.source,mode:'adaptive',seconds:laborSeconds,referenceQuantity:requirement.adaptiveRate.referenceQuantity,basis:profile.batchBasis.unit}:approval&&!retiredStandardRate(profile,approval) ? { ...approval } : null,
    ...(mappedContributions?{mappedContributions}:{}),
    ...(requirement.rateProvenance?{rateProvenance:requirement.rateProvenance}:{}),
    waitingSeconds: labor.waitingSeconds ?? null, issues: [...issues, ...values.outputIssues] };
}
function batchAdaptiveCompatible(profile,quantity){return profile.batchBasis?.confirmed&&Number.isFinite(quantity)&&quantity>0;}

function estimateBatch(version, scheduled, decisions, occurrences = {}, operationalIssue = () => null, skip = []) {
  const quantity = amount(scheduled, { optional: true });
  if (!Array.isArray(decisions)) throw fail('Review the optional and conditional requirements before estimating a batch.');
  if (!Array.isArray(skip)) throw fail('Choose valid exclusions for conditional requirements.');
  if (!occurrences || typeof occurrences !== 'object' || Array.isArray(occurrences)) throw fail('Enter valid occurrence counts.');
  const requirements = version.requirements.filter(req => req.disposition === 'included');
  const eligible = new Set(requirements.filter(req => req.designation !== 'required').map(req => req.id));
  const selected = new Set(decisions);
  const excluded = new Set(skip);
  if (decisions.length !== selected.size || decisions.some(id => !eligible.has(id))) throw fail('Choose valid optional or conditional requirements.');
  if (skip.length !== excluded.size || skip.some(id => !eligible.has(id) || selected.has(id))) throw fail('Choose distinct optional or conditional exclusions.');
  const pending = requirements.filter(req => (req.designation === 'conditional' || req.alternative) && !selected.has(req.id) &&
    !excluded.has(req.id) && !requirements.some(other => other.id !== req.id && selected.has(other.id) && req.alternative &&
    other.alternative?.trim().toLowerCase() === req.alternative.trim().toLowerCase()));
  const chosen = requirements.filter(req => req.designation === 'required' || selected.has(req.id));
  const alternatives = chosen.map(req => req.alternative?.trim().toLowerCase()).filter(Boolean);
  if (alternatives.length !== new Set(alternatives).size) throw fail('Choose at most one requirement from each alternative group.');
  const rows = chosen.map(req => {
    const issue = operationalIssue(req);
    const process=req.processKey?{processKey:req.processKey,processScope:processScope(version.id,req,scheduled),processDependencies:req.processDependencies||[]}:{};
    if (req.labor.method === 'fixed-occurrence' && (!Object.hasOwn(occurrences, req.id) || occurrences[req.id] == null)) {
      const estimate = estimateRequirement(version.config, req, scheduled, 1, issue);
      return { ...process,id: req.id, name: req.name, phase: req.phase, taskId:req.timingTaskId ?? req.taskId, ...estimate,
        laborQuantity:null, laborSeconds:null,personHours:null,fixedLaborSeconds:null,variableLaborSeconds:null,
        issues: [...estimate.issues, 'Enter an occurrence count for this requirement.'] };
    }
    return { ...process,id: req.id, name: req.name, phase: req.phase, taskId:req.timingTaskId ?? req.taskId,
      ...estimateRequirement(version.config, req, scheduled, occurrences[req.id] ?? 1, issue) };
  });
  const known = rows.reduce((sum, row) => sum + (row.laborSeconds ?? 0), 0);
  const knownLaborSeconds = rows.some(row => row.laborSeconds != null) && Number.isFinite(known) ? known : null;
  const unresolved = rows.filter(row => row.laborSeconds == null).length + pending.length;
  const phaseTotals = [...new Set([...rows, ...pending].map(row => row.phase))].map(phase => {
    const work = rows.filter(row => row.phase === phase);
    const known = work.filter(row => row.laborSeconds != null);
    const subtotal = known.reduce((sum, row) => sum + row.laborSeconds, 0);
    const missing = work.length - known.length + pending.filter(row => row.phase === phase).length;
    return { phase, knownLaborSeconds: known.length && Number.isFinite(subtotal) ? subtotal : null,
      totalLaborSeconds: work.length && !missing && Number.isFinite(subtotal) ? subtotal : null, unresolved: missing };
  });
  const warnings = [
    ...(version.adaptiveIssues||[]),
    ...(quantity == null ? ['Scheduled quantity is missing.'] : []),
    ...pending.map(req => req.name + ' · Confirm whether this conditional or alternative requirement applies.'),
    ...(knownLaborSeconds == null && rows.some(row => row.laborSeconds != null) ? ['Labor subtotal exceeds the supported numeric range.'] : [])
  ];
  return { engineVersion: version.config.standardized?'4':ENGINE_VERSION, ...(version.adaptiveSummary?{adaptiveSummary:version.adaptiveSummary}:{}),
    ...(version.config.standardized?{processTotals:rows.map(row=>({processKey:row.processKey,phase:row.name,knownLaborSeconds:row.laborSeconds,totalLaborSeconds:row.laborSeconds,unresolved:row.laborSeconds==null?1:0}))}:{}),versionId: version.id, version: version.version, itemId: version.item_id,
    scheduledQuantity: quantity, scheduledBasis: version.config.batchBasis.confirmed ? version.config.batchBasis.unit : null,
    batchCount: 1, apply: [...selected], skip: [...excluded], occurrences, rows, pending: pending.map(req => ({
      id: req.id, name: req.name, phase: req.phase, condition: req.condition, alternative: req.alternative
    })), unresolved, phaseTotals, warnings, knownLaborSeconds,
    totalLaborSeconds: rows.length && !unresolved && quantity != null ? knownLaborSeconds : null };
}

module.exports = { ENGINE_VERSION, estimateRequirement, quantities, estimateBatch };
