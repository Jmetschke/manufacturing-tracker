const bases = ['piece', 'retail unit', 'package', 'multipack', 'bag', 'case',
  'g', 'kg', 'oz', 'lb', 'ml', 'l', 'fl oz', 'batch', 'occurrence'];
const phases = ['Cooking', 'Processing', 'Packaging', 'Other or Unclassified'];
const conversions = ['unit', 'ratio', 'group', 'fixed', 'weight'];
const roundingRules = ['exact', 'up', 'down', 'nearest'];
const laborMethods = ['quantity', 'fixed-batch', 'fixed-occurrence', 'setup-plus-quantity', 'manual'];
const variable = method => ['quantity', 'setup-plus-quantity'].includes(method);
// Archived legacy timing approvals remain stored, but cannot drive a new
// standardized production estimate. Cross-location measured/manual rates stay eligible.
const legacyLaborSources=new Set(['mapped','exact','family','task-wide','imported','mapped_historical_estimate','local_historical_task','imported_ghost']);
const retiredStandardRate=(profile,approval)=>profile?.standardized===true&&Boolean(approval&&legacyLaborSources.has(approval.source));
const pieceBasis = Object.freeze({ unit: 'piece', confirmed: true });
const fail = (message, status = 400) => Object.assign(new Error(message), { status });

function text(value, limit = 2000) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > limit) throw fail('Enter text within the allowed length.');
  return value.trim();
}

function choice(value, options, label) {
  if (!options.includes(value)) throw fail('Choose ' + label + '.');
  return value;
}

function amount(value, { zero = false, optional = false } = {}) {
  if (value == null && optional) return null;
  if (typeof value !== 'number' || !Number.isFinite(value) || value > 1e12 || (zero ? value < 0 : value <= 0)) {
    throw fail('Enter a valid numeric amount.');
  }
  return value;
}

function date(value, optional = true) {
  if (!value && optional) return null;
  if (typeof value !== 'string' || !/^[1-9]\d{3}-\d\d-\d\d$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || new Date(value).toISOString().slice(0, 10) !== value) throw fail('Enter a valid date.');
  return value;
}

function id(value) {
  if (value == null) return null;
  if (!Number.isSafeInteger(value) || value < 1) throw fail('Select a valid catalog ID.');
  return value;
}

function basis(value) {
  if (!value?.unit) return { unit: null, confirmed: false };
  const unit = text(value.unit, 60).toLowerCase();
  if (!bases.includes(unit) && !/^other: [a-z0-9][a-z0-9 /.()_-]*$/.test(unit)) throw fail('Choose a measurement basis.');
  return { unit, confirmed: value.confirmed === true };
}

function conversion(value) {
  if (!value?.method) return null;
  const method = choice(value.method, conversions, 'a conversion method');
  return { method, factor: method === 'unit' ? 1 : amount(value.factor),
    rounding: choice(value.rounding, roundingRules, 'a rounding rule'), confirmed: value.confirmed === true,
    binding: text(value.binding, 160) || null };
}

function bindConversion(rule, source, target, previous) {
  if (!rule?.confirmed) return rule;
  const binding = JSON.stringify([rule.method === 'fixed' ? null : source.unit, target.unit]);
  if ((rule.binding || previous?.binding || binding) !== binding) {
    return { ...rule, confirmed: false, binding: null };
  }
  return { ...rule, binding };
}

function labor(value) {
  if (!value?.method) return { method: null, setupSeconds: null, waitingSeconds: amount(value?.waitingSeconds, { zero: true, optional: true }) };
  const method = choice(value.method, laborMethods, 'a labor method');
  return { method, setupSeconds: method === 'setup-plus-quantity' ? amount(value.setupSeconds) : null,
    waitingSeconds: amount(value.waitingSeconds, { zero: true, optional: true }) };
}

function normalizeRequirement(value) {
  const name = text(value.name, 180);
  if (!name) throw fail('Enter a requirement name.');
  const designation = choice(value.designation, ['required','optional','conditional'], 'a requirement designation');
  const disposition = choice(value.disposition, ['included','excluded','suggested'], 'a review disposition');
  const rateState = choice(value.rateState || 'pending', ['pending','unresolved'], 'an unresolved rate status');
  return {
    id: value.id, ...(value.processKey?{processKey:text(value.processKey,60),processDependencies:normalizeDependencies(value.processDependencies),schedulingNote:text(value.schedulingNote,500)}:{}), name, taskId: id(value.taskId), timingTaskId: id(value.timingTaskId), phase: choice(value.phase, phases, 'a production phase'),
    designation, disposition, condition: text(value.condition, 300), alternative: text(value.alternative, 100),
    taskBasis: basis(value.taskBasis), timingBasis: basis(value.timingBasis), outputBasis: basis(value.outputBasis),
    scheduleConversion: conversion(value.scheduleConversion), timingConversion: conversion(value.timingConversion),
    handledPieceLabor: value.handledPieceLabor === true,
    handledConversion: conversion(value.handledConversion), outputConversion: conversion(value.outputConversion),
    outputSource: choice(value.outputSource || 'task', ['task', 'handled'], 'the finished output source'),
    packagingMaterials: normalizeMaterials(value.packagingMaterials),
    labor: labor(value.labor), notes: text(value.notes), reviewNote: text(value.reviewNote),
    reviewed: value.reviewed === true, rateState, unresolvedReason: text(value.unresolvedReason, 1000)
  };
}

function normalizeDependencies(values=[]){
  if(!Array.isArray(values)||values.length>6||new Set(values.map(row=>row?.key)).size!==values.length)throw fail('Choose distinct process dependencies.');
  return values.map(row=>({key:text(row.key,60),waitHours:amount(row.waitHours??0,{zero:true})}));
}
function normalizeMaterials(values = []) {
  if (!Array.isArray(values) || values.length > 30) throw fail('Enter up to 30 packaging material requirements.');
  return values.map(value => {
    const name = text(value?.name, 180);
    if (!name) throw fail('Enter a name for each packaging material.');
    return { name, basis: basis(value.basis), conversion: conversion(value.conversion) };
  });
}

function profile(value) {
  return { ...(value.standardized===true?{standardized:true}:{}), batchQuantity: amount(value.batchQuantity, { optional: true }), batchBasis: basis(value.batchBasis),
    outputBasis: basis(value.outputBasis), effectiveDate: date(value.effectiveDate), notes: text(value.notes),
    processConfirmed: value.processConfirmed === true, processReview: text(value.processReview, 1000) };
}

function calculated(rule, input, source, target, timing = false) {
  if (!rule?.confirmed || !target?.confirmed || (rule.method !== 'fixed' && !source?.confirmed)) {
    throw fail('Confirm the quantity bases, conversion, and rounding rule.');
  }
  if (timing && rule.method === 'fixed') throw fail('A historical unit conversion must scale with task quantity.');
  const weight = unit => ['g','kg','oz','lb'].includes(unit);
  if (rule.method === 'weight' && (!weight(source.unit) || !weight(target.unit))) throw fail('Weight conversion requires two explicit weight units.');
  if (rule.method === 'unit' && source.unit !== target.unit) throw fail('One-to-one requires matching bases. Confirm an explicit ratio for different bases.');
  let quantity;
  switch (rule.method) {
    case 'fixed': quantity = rule.factor; break;
    case 'group': quantity = input / rule.factor; break;
    default: quantity = input * rule.factor;
  }
  const rounding = { up: Math.ceil, down: Math.floor, nearest: Math.round };
  if (rounding[rule.rounding]) quantity = rounding[rule.rounding](quantity);
  if (!Number.isFinite(quantity) || quantity > 1e15) throw fail('Converted quantity exceeds the supported range.');
  return quantity;
}

function rateFingerprint(requirement) {
  return JSON.stringify([requirement.taskId, requirement.timingTaskId, requirement.timingBasis, requirement.taskBasis,
    requirement.timingConversion, requirement.labor.method, Boolean(requirement.handledPieceLabor)]);
}

function validatePieceLabor(config, requirement) {
  const { taskBasis, timingBasis, timingConversion, handledConversion, labor } = requirement;
  if (!variable(labor.method) || !taskBasis.confirmed || taskBasis.unit !== 'piece' ||
      !timingBasis.confirmed || timingBasis.unit !== 'piece' ||
      (timingConversion && (!timingConversion.confirmed || timingConversion.method !== 'unit' || timingConversion.rounding !== 'exact'))) {
    throw fail('Individual-piece labor requires a quantity-based method and confirmed piece bases without grouping or rounding in the labor conversion.');
  }
  if (config.batchBasis.confirmed && config.batchBasis.unit === 'piece') {
    if (handledConversion && (!handledConversion.confirmed || handledConversion.method !== 'unit' || handledConversion.rounding !== 'exact')) {
      throw fail('For a batch scheduled in pieces, individual-piece labor uses every scheduled piece.');
    }
  } else if (!handledConversion || !['unit','ratio','group','weight'].includes(handledConversion.method)) {
    throw fail('Confirm how many individual pieces are handled per scheduled unit.');
  }
}

function review(version, forPublish = false) {
  const { config, requirements } = version;
  const errors = [], forecast = [];
  const included = requirements.filter(req => req.disposition === 'included');
  if (!config.processConfirmed || !config.processReview) errors.push('Confirm the complete manufacturing requirement set and record the review reason.');
  if (!config.batchQuantity || !config.batchBasis.confirmed) errors.push('Confirm the standard batch quantity and scheduled quantity basis.');
  if (!included.length) errors.push('Include at least one reviewed manufacturing requirement.');
  if (forPublish && !config.effectiveDate) errors.push('Choose an effective date.');
  let approved = 0, missingBases = 0, missingConversions = 0, missingRates = 0, pendingReview = 0, pendingQuality = 0;
  for (const req of requirements) {
    const add = message => errors.push(req.name + ' · ' + message);
    const gap = message => forecast.push(req.name + ' · ' + message);
    if (req.disposition === 'suggested' || !req.reviewed || !req.reviewNote) {
      add('Review this suggestion and include or exclude it with a reason.');
      pendingReview++;
      if (req.diagnosticWarnings?.length || req.mappingIssues?.length) pendingQuality++;
    }
    if (req.disposition !== 'included') continue;
    if (req.designation === 'conditional' && !req.condition) add('Describe when this requirement applies.');
    if (req.alternative && req.designation !== 'conditional') add('An alternative must be conditional and describe its applicability.');
    if (!req.taskBasis.confirmed) { add('Confirm the required task quantity basis.'); missingBases++; }
    if (req.outputBasis.unit && !req.outputBasis.confirmed) { gap('Confirm the configured actual output basis.'); missingBases++; }
    if (config.batchQuantity) {
      try { calculated(req.scheduleConversion, config.batchQuantity, config.batchBasis, req.taskBasis); }
      catch (error) { add(error.message); missingConversions++; }
    }
    if (!req.labor.method) add('Choose a labor estimation method.');
    if (variable(req.labor.method)) {
      if (!req.timingBasis.confirmed) { missingBases++; gap('Confirm the historical rate quantity basis.'); }
      if (!req.timingBasis.confirmed || !req.taskBasis.confirmed || (req.timingBasis.unit !== req.taskBasis.unit || req.timingConversion)) {
        try { calculated(req.timingConversion, 1, req.taskBasis, req.timingBasis, true); }
        catch (error) { gap(error.message); missingConversions++; }
      }
    }
    if (req.handledPieceLabor) {
      try {
        validatePieceLabor(config, req);
        if (config.batchQuantity && req.handledConversion) calculated(req.handledConversion, config.batchQuantity, config.batchBasis, pieceBasis);
      } catch (error) { add(error.message); }
    }
    if (req.outputConversion || req.packagingMaterials?.length) {
      const { finishedOutputQuantity, outputIssues } = require('./production-forecast').quantities(config, req, config.batchQuantity);
      if (finishedOutputQuantity == null || outputIssues.length) {
        gap(outputIssues.join(' ') || 'Confirm how finished output and packaging materials are calculated.');
      }
    }
    if (req.adaptiveRate&&config.standardized||req.approval&&!retiredStandardRate(config,req.approval)) approved++;
    else {
      missingRates++;
      const retired=retiredStandardRate(config,req.approval);
      gap(retired?'Legacy timing estimate retired; enter manual labor or use verified standardized measurements.':'Approved labor rate unavailable.');
      if (!retired&&(req.rateState !== 'unresolved' || !req.unresolvedReason)) add('Approve a rate or explicitly document why it remains unresolved.');
    }
  }
  if (!config.batchBasis.confirmed) missingBases++;
  if (config.outputBasis.unit && !config.outputBasis.confirmed) { missingBases++; forecast.push('Confirm the configured profile output basis.'); }
  return { errors, forecast, confirmedCount: config.processConfirmed && config.processReview && !pendingReview ? included.length : null, approved,
    missingBases, missingConversions, missingRates, pendingReview, pendingQuality,
    forecastReady: !errors.length && !forecast.length };
}

module.exports = { bases, phases, conversions, roundingRules, laborMethods, variable, fail, text, amount, date, id,basis,conversion,
  profile, normalizeRequirement, bindConversion, calculated, rateFingerprint, validatePieceLabor, pieceBasis,retiredStandardRate,
  preview: (...args) => require('./production-forecast').estimateRequirement(...args), review };
