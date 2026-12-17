const config = require('../public/production-calendar-config');
const identity = require('./production-identity');
const { history, summarize, productionActual, countFields } = require('./production-readiness-history');

const key = value => String(value ?? '').trim().replace(/\s+/g, ' ').toLowerCase();
const unique = values => [...new Set(values)];
const positive = value => Number.isFinite(Number(value)) && Number(value) > 0;
const phaseByStep = { cooking: 'Cooking', postCookingProcessing: 'Processing', packaging: 'Packaging', sealed: 'Packaging',
  counted: 'Packaging', finalCountEnteredMetrc: 'Other or Unclassified' };
const groupedUnit = /count|bagging|packag|filling|multipack/i;
const fail = message => Object.assign(new Error(message), { status: 400 });

function group(rows, index) {
  const grouped = new Map();
  for (const row of rows) {
    const value = index(row);
    if (!grouped.has(value)) grouped.set(value, []);
    grouped.get(value).push(row);
  }
  return grouped;
}

function filters(query) {
  const result = {};
  for (const field of ['q','product','brand','task','phase','issue','from','to','scope']) {
    if (query[field] == null || query[field] === '') continue;
    if (typeof query[field] !== 'string' || query[field].length > 180) throw fail('Invalid diagnostic filter.');
    result[field] = query[field].trim();
  }
  for (const date of [result.from, result.to].filter(Boolean)) {
    if (!/^[1-9]\d{3}-\d\d-\d\d$/.test(date) || !Number.isFinite(Date.parse(date))
      || new Date(date).toISOString().slice(0, 10) !== date) throw fail('Enter a valid historical date.');
  }
  if (result.from && result.to && result.from > result.to) throw fail('Start date must be before or equal to end date.');
  result.page = Number(query.page || 1);
  if (!Number.isSafeInteger(result.page) || result.page < 1) throw fail('Invalid page.');
  return result;
}

const metricLabels = {
  unfinished: 'Unfinished timers', awaiting_quantity: 'Ended timers awaiting quantity', missing_quantity: 'Missing quantities',
  nonpositive_quantity: 'Zero or negative quantities', invalid_quantity: 'Invalid quantities',
  invalid_duration: 'Missing, zero, or invalid durations', threshold: 'At or over an existing task alert level',
  flagged: 'Existing open entry flags', reviewed: 'Existing concern review or notes',
  test_records: 'Potential test activity under the existing 2026-05-21 cutoff',
  overlap: 'Potential overlapping timer intervals', shared_quantity: 'Potential repeated shared batch quantities',
  ambiguous_employee: 'Ambiguous historical employee names', ambiguous_date: 'Missing or invalid work dates',
  invalid_interval: 'Missing or invalid timer timestamps'
};

function quality(rate, oldDate) {
  const issues = Object.entries(metricLabels).flatMap(([field, name]) => rate[field] ? [name + ' (' + rate[field] + ')'] : []);
  if (rate.valid > 0 && rate.valid < 3) issues.push('Small sample (under 3 usable observations)');
  if (rate.first && rate.first < oldDate) issues.push('Includes observations older than one year');
  return issues;
}

function makeCsv(list) {
  const rate = source => source ? JSON.stringify(source) : '';
  const header = ['Product ID','Product','Brand','Type','Alternate names','Calendar names','Default batch quantity',
    'Scheduled batch basis','Actual output bases','Confirmed output target bases','Product warnings','Task ID','Task','Phase','Sources',
    'Task mapping conflicts','Historical basis','Required task basis','Status','Warnings','Next action',
    ...countFields, 'Recorded seconds','Recorded quantity','Seconds per recorded unit','Recorded units per hour',
    'Earliest valid date','Latest valid date','Exact candidate','Family candidates','Task-wide candidate','Imported candidates',
    'Production sessions','Production person-hours','Profile status','Profile version','Confirmed requirements',
    'Approved rates','Unresolved profile bases','Missing conversions','Missing approved rates','Outstanding reviews','Outstanding diagnostic reviews','Forecast status'];
  const cell = value => {
    let text = String(value ?? '');
    if (typeof value === 'string' && /^[\s\uFEFF]*[=+\-@\t\r\n]/.test(text)) text = "'" + text;
    return '"' + text.replace(/"/g, '""') + '"';
  };
  return [header, ...list.flatMap(product => (product.requirements.length ? product.requirements : [null]).map(req => [
    product.id, product.name, product.brand, product.kind, product.alternateNames.join(' | '), product.calendarNames.join(' | '),
    product.batchSize, product.batchBasis, JSON.stringify(product.output.bases), JSON.stringify(product.output.targetBases),
    product.warnings.join(' | '), req?.id, req?.name, req?.phase, req?.sources.join(' | '), req?.mapping.join(' | '),
    req?.historicalBasis, req?.taskBasis, req?.statuses.join(' | '), req?.warnings.join(' | '), req?.action,
    ...countFields.map(field => req?.exact?.[field]), req?.exact?.seconds, req?.exact?.quantity, req?.exact?.secondsPerUnit,
    req?.exact?.unitsPerHour, req?.exact?.first, req?.exact?.last, rate(req?.exact), rate(req?.family), rate(req?.taskWide),
    rate(req?.references), product.actual?.sessions, product.actual && product.actual.active_ms / 3600000,
    product.profile?.status, product.profile?.version, product.profile?.confirmedCount, product.profile?.approved,
    product.profile?.missingBases, product.profile?.missingConversions, product.profile?.missingRates, product.profile?.pendingReview, product.profile?.pendingQuality,
    product.profile?.forecastStatus
  ]))].map(row => row.map(cell).join(',')).join('\r\n') + '\r\n';
}

module.exports = function createReadiness({ allSql, calendarRows, batchAliases, checklistRequirements, checklistAliases, rateGroups,
  requireAdmin, profileSummaries = async () => new Map(), clock = () => new Date() }) {
  async function inspect(query = {}, asCsv = false, target = {}) {
    const filter = filters(query);
    const [items, tasks, assignments, metrc, references, logs, actual, output, schedule, profiles] = await Promise.all([
      allSql('SELECT id,name,production_company,common_name,distru_name,alternate_names,batch_size,master_source_file FROM items'),
      allSql('SELECT id,name FROM tasks'),
      allSql('SELECT item_id,task_id FROM item_task_assignments'),
      allSql('SELECT item_id,metrc_name FROM item_metrc_names'),
      allSql('SELECT task_name,average_seconds_per_unit,entries,total_quantity,total_duration_seconds,source_file_name,imported_at FROM task_average_references'),
      history(allSql, filter.from, filter.to), productionActual(allSql, filter.from, filter.to),
      allSql(`SELECT item_id,kind,basis,COUNT(*) AS events,COUNT(DISTINCT batch_id) AS batches,MAX(recorded_at) AS latest
        FROM production_output_events o WHERE NOT EXISTS (SELECT 1 FROM production_output_events n WHERE n.supersedes_id = o.id)
        GROUP BY item_id,kind,basis`),
      calendarRows(), target.itemId ? new Map() : profileSummaries()
    ]);
    const itemsById = new Map(items.map(item => [item.id, item]));
    const tasksById = new Map(tasks.map(task => [task.id, task]));
    const tasksByName = group(tasks, task => key(task.name));
    const refsByTask = group(references, reference => key(reference.task_name));
    const logsByItem = group(logs.filter(row => row.matched_item != null), row => row.item_id);
    const exact = new Map(logs.map(row => [JSON.stringify([row.item_id, row.task_id]), row]));
    const nonproduction = new Set([...config.nonProductionBatchItemNames].map(key));
    const byTask = group(logs.filter(row => row.matched_item != null && row.matched_task != null
      && !nonproduction.has(key(itemsById.get(row.item_id).name))), row => row.task_id);
    const taskWideRates = new Map([...byTask].map(([id, rows]) => [id, summarize(rows, itemsById)]));
    const familyRates = new Map();
    const assignmentsByItem = group(assignments, row => row.item_id);
    const metrcByItem = group(metrc, row => row.item_id);
    const outputByItem = group(output, row => row.item_id);
    const actualByItem = new Map(actual.map(row => [row.item_id, row]));
    const displayAliases = new Map();
    const nameIndex = new Map();
    const itemWarnings = new Map();
    const oldDate = new Date(clock().getTime() - 365 * 86400000).toISOString().slice(0, 10);
    const orphanLogs = logs.filter(row => row.matched_item == null || row.matched_task == null);
    const orphanAssignments = assignments.filter(row => !itemsById.has(row.item_id) || !tasksById.has(row.task_id));
    for (const item of items) {
      const aliases = unique([item.common_name, item.distru_name, item.alternate_names,
        ...String(item.alternate_names || '').split(/[;\n|]+/), ...(metrcByItem.get(item.id) || []).map(row => row.metrc_name)]
        .map(name => String(name || '').trim()).filter(name => name && key(name) !== key(item.name)));
      displayAliases.set(item.id, aliases);
      itemWarnings.set(item.id, new Set());
      for (const name of unique([item.name, ...aliases].map(key))) {
        if (!nameIndex.has(name)) nameIndex.set(name, []);
        nameIndex.get(name).push(item);
      }
    }
    for (const [name, matches] of nameIndex) {
      if (matches.length > 1) for (const item of matches) itemWarnings.get(item.id).add('Ambiguous product name or alternate name: ' + name);
    }

    const calendar = new Map();
    const readCalendar = name => {
      if (!calendar.has(name)) calendar.set(name, { name, brands: new Set(), tasks: new Set(), warnings: new Set(),
        batches: 0, missingIdentity: 0, missingQuantity: 0 });
      return calendar.get(name);
    };
    for (const name of unique([...config.hijnxBatchOptions, ...config.sbBatchOptions, ...Object.keys(batchAliases),
      ...Object.keys(config.batchTaskTemplatesByItem)])) readCalendar(name);
    const calendarIssues = { unsupportedRows: 0, unresolvedGeneratedTasks: 0, duplicateBatchIds: 0, duplicateTaskIds: 0 };
    const batchIds = new Set(), taskIds = new Set();
    for (const row of schedule) {
      let payload;
      try {
        if (!row.tasks) continue;
        payload = typeof row.tasks === 'string' ? JSON.parse(row.tasks) : row.tasks;
        if (Array.isArray(payload)) payload = { tasks: payload };
        if (!payload || typeof payload !== 'object') {
          calendarIssues.unsupportedRows++;
          continue;
        }
        for (const field of ['batchHijnx','batchSb']) {
          if (typeof payload[field] === 'string') payload = { ...payload, [field]: [payload[field]] };
        }
        if (['batchHijnx','batchSb','tasks','processingTasks'].some(field => payload[field] != null && !Array.isArray(payload[field]))) {
          calendarIssues.unsupportedRows++;
          continue;
        }
      } catch { calendarIssues.unsupportedRows++; continue; }
      const batches = identity.batches(payload);
      for (const batch of batches) {
        const entry = readCalendar(batch.name);
        entry.brands.add(batch.type === 'hijnx' ? 'Hijnx' : 'Snackbar');
        entry.batches++;
        if (!positive(batch.batch.units)) entry.missingQuantity++;
        const id = batch.batch.batch_id;
        if (!identity.uuid(id)) entry.missingIdentity++;
        else if (batchIds.has(id)) calendarIssues.duplicateBatchIds++;
        else batchIds.add(id);
      }
      for (const { task } of identity.generatedTasks(payload)) {
        const parent = identity.resolveParent(task, batches);
        const ambiguousLegacy = parent && !task.batch_id && batches.some(batch => batch !== parent && batch.name === parent.name && batch.type === parent.type);
        const taskId = task.batch_task_id;
        if (identity.uuid(taskId)) {
          if (taskIds.has(taskId)) calendarIssues.duplicateTaskIds++;
          taskIds.add(taskId);
        }
        if (!parent || ambiguousLegacy || typeof task.text !== 'string' || !task.text.trim()) calendarIssues.unresolvedGeneratedTasks++;
        else readCalendar(parent.name).tasks.add(task.text);
      }
    }

    const entriesByItem = new Map();
    const unresolved = [];
    for (const entry of calendar.values()) {
      if (nonproduction.has(key(entry.name))) continue;
      const targets = unique([entry.name, batchAliases[entry.name], config.productionBatchItemAliases[entry.name]].filter(Boolean));
      const candidates = unique(targets.flatMap(name => nameIndex.get(key(name)) || []));
      const explicit = candidates.filter(item => targets.some(label => key(label) === key(item.name)));
      if (candidates.length === 1 && explicit.length === 1) {
        const id = candidates[0].id;
        if (!entriesByItem.has(id)) entriesByItem.set(id, []);
        entriesByItem.get(id).push(entry);
      } else {
        const warning = candidates.length > 1 ? 'Calendar label maps to multiple item IDs' :
          candidates.length ? 'Alternate-name match only; confirm the calendar mapping' : 'No item ID matches this calendar label';
        for (const item of candidates) itemWarnings.get(item.id).add(warning + ': ' + entry.name);
        unresolved.push({ entry, targets, candidates: candidates.map(item => ({ id: item.id, name: item.name })), warning });
      }
    }

    function makeProduct(item, entries, unresolvedEntry) {
      const warnings = new Set(item ? itemWarnings.get(item.id) : [unresolvedEntry.warning]);
      const name = item?.name || unresolvedEntry.entry.name;
      const labels = unique([name, ...(unresolvedEntry?.targets || []), ...entries.flatMap(entry =>
        [entry.name, batchAliases[entry.name], config.productionBatchItemAliases[entry.name]].filter(Boolean))]);
      const observed = logsByItem.get(item?.id) || [];
      const assigned = assignmentsByItem.get(item?.id) || [];
      const counts = { batches: 0, missingIdentity: 0, missingQuantity: 0 };
      for (const entry of entries) for (const field of Object.keys(counts)) counts[field] += entry[field];
      const staticTemplates = labels.flatMap(label => config.batchTaskTemplatesByItem[label] || []);
      const kind = !item ? 'Unresolved calendar product' : nonproduction.has(key(name)) ? 'Nonproduction' :
        item.production_company || staticTemplates.length || entries.length || assigned.length || checklistRequirements.has(key(name))
          ? 'Manufacturing' : 'Unclassified item';
      const isProduction = kind === 'Manufacturing' || !item;
      const requirements = new Map();
      function add(name, source, taskId = null, step = null) {
        const taskKey = key(name);
        const matches = tasksByName.get(taskKey) || [];
        const controlOnly = source === 'Checklist control only';
        const resolved = controlOnly ? null : taskId ?? (matches.length === 1 ? matches[0].id : null);
        const rowKey = controlOnly ? 'checklist:' + step : resolved == null ? taskKey : 'id:' + resolved;
        if (!requirements.has(rowKey)) requirements.set(rowKey, { id: resolved, name: tasksById.get(resolved)?.name || name,
          sources: new Set(), names: new Set(), steps: new Set(), mapping: new Set() });
        const row = requirements.get(rowKey);
        row.sources.add(source);
        row.names.add(name);
        if (step) row.steps.add(step);
        if (matches.length > 1) row.mapping.add('Multiple task IDs share this name: ' + matches.map(task => task.id).join(', '));
        if (!tasksById.has(resolved)) row.mapping.add('No unique timing task ID for this label');
        return row;
      }
      for (const link of assigned) add(tasksById.get(link.task_id)?.name || 'Missing task #' + link.task_id, 'Item-task assignment', link.task_id);
      if (isProduction) {
        for (const template of staticTemplates) add(template.task, 'Calendar template');
        if (!staticTemplates.length && assigned.length) for (const link of assigned) {
          if (tasksById.has(link.task_id)) add(tasksById.get(link.task_id).name, 'Calendar assignment fallback', link.task_id);
        }
        for (const entry of entries) for (const name of entry.tasks) add(name, 'Saved calendar task');
      }
      const mappedSteps = new Set();
      if (isProduction) for (const label of labels) {
        for (const [step, names] of Object.entries(checklistRequirements.get(key(label)) || {})) {
          mappedSteps.add(step);
          for (const task of names) {
            const row = add(task, 'Checklist rule', null, step);
            const aliases = [...checklistAliases(task)].filter(alias => key(alias) !== key(task));
            for (const alias of aliases) {
              const matches = tasksByName.get(key(alias)) || [];
              if (!matches.length) continue;
              row.mapping.add('Completion alias also accepts ' + matches.map(match => match.name).join(', ') + '; timing equivalence requires review');
            }
          }
        }
      }
      if (isProduction) for (const step of config.batchChecklistItems) if (!mappedSteps.has(step.key)) {
        const row = add(step.label, 'Checklist control only', null, step.key);
        row.mapping.add('No configured timing task for this checklist control');
      }
      for (const row of observed) add(tasksById.get(row.task_id)?.name || (row.task_id == null ? 'No task recorded' : 'Missing task #' + row.task_id),
        'Historical log', row.task_id);
      if (item?.id === target.itemId && tasksById.has(target.taskId)) {
        add(tasksById.get(target.taskId).name, 'Historical rate lookup', target.taskId);
      }
      const batchSize = positive(item?.batch_size) ? Number(item.batch_size) : null;
      if (isProduction && !batchSize) warnings.add('No default batch quantity');
      if (isProduction) warnings.add('Scheduled batch quantity basis unconfirmed');
      if (counts.missingIdentity) warnings.add(counts.missingIdentity + ' saved batches lack a permanent ID');
      if (counts.missingQuantity) warnings.add(counts.missingQuantity + ' saved batches lack a positive quantity');
      const familyGroups = item ? rateGroups.filter(pool => pool.itemNames.some(name => key(name) === key(item.name))) : [];
      const flags = [];
      for (const row of requirements.values()) {
        const sources = [...row.sources];
        const requirement = sources.some(source => !['Historical log','Checklist control only','Historical rate lookup'].includes(source));
        if (sources.includes('Calendar template') && !sources.includes('Item-task assignment')) row.mapping.add('Calendar template task is absent from assignments');
        if (staticTemplates.length && sources.includes('Item-task assignment') && !sources.includes('Calendar template')) row.mapping.add('Assigned task is absent from the configured calendar template');
        if (row.steps.size > 1) row.mapping.add('Same task appears under multiple checklist controls');
        if (row.names.size > 1) row.mapping.add('Sources use multiple spellings or case variants: ' + [...row.names].join(', '));
        const historicalSource = sources.includes('Historical log');
        const exactRow = item && (row.id != null || historicalSource) && exact.get(JSON.stringify([item.id, row.id]));
        const exactRate = summarize(exactRow ? [exactRow] : [], itemsById);
        const taskRows = byTask.get(row.id) || [];
        const taskWide = row.id == null ? null : taskWideRates.get(row.id) || summarize([], itemsById);
        const wider = taskRows.some(log => log.item_id !== item?.id && log.valid > 0);
        const family = familyGroups.filter(pool => row.id != null && pool.taskNames.some(name => key(name) === key(row.name))).map(pool => {
          const poolKey = JSON.stringify([pool.name, row.id]);
          if (!familyRates.has(poolKey)) familyRates.set(poolKey, {
            name: pool.name, configuredProducts: pool.itemNames,
            ...summarize(taskRows.filter(log => pool.itemNames.includes(itemsById.get(log.item_id)?.name)), itemsById)
          });
          return familyRates.get(poolKey);
        });
        const references = sources.includes('Checklist control only') ? [] : refsByTask.get(key(row.name)) || [];
        const conflicts = unique(references.map(ref => ref.average_seconds_per_unit)).length > 1;
        const warnings = quality(exactRate, oldDate);
        if (conflicts) warnings.push('Conflicting imported reference rates match this task name');
        if (references.some(ref => !positive(ref.average_seconds_per_unit))) warnings.push('Invalid or nonpositive imported reference rate');
        const conversionReview = isProduction && groupedUnit.test(row.name);
        const alternative = family.some(rate => rate.secondsPerUnit != null) || wider ||
          references.some(ref => positive(ref.average_seconds_per_unit));
        const statuses = [exactRate.secondsPerUnit != null ? 'Historical timing available' : 'Missing historical timing'];
        if (isProduction) statuses.push('Quantity basis unconfirmed', 'Forecast approval pending');
        if (conversionReview) statuses.push('Grouped-unit operation; review whether conversion is required');
        if (row.mapping.size) statuses.push('Task mapping unresolved');
        if (!item) statuses.push('Product mapping unresolved');
        if (!requirement) statuses.push('Production requirement unresolved');
        if (family.some(rate => rate.secondsPerUnit != null)) statuses.push('Candidate family rate available');
        if (wider) statuses.push('Candidate task-wide rate available');
        if (references.length) statuses.push('Imported reference available');
        if (warnings.length) statuses.push('Data quality review suggested');
        const priority = !item || row.mapping.size ? 1 : !requirement ? 2 : exactRate.secondsPerUnit == null && !alternative ? 3 : warnings.length ? 4 : 5;
        const action = [
          !item ? 'Resolve product mapping' : row.mapping.size ? 'Resolve task mapping' : null,
          !requirement ? 'Confirm production requirement' : null,
          warnings.length ? 'Review supporting records or references' : null,
          !exactRate.valid && !alternative ? 'Collect detailed timing observations' : null,
          !exactRate.valid && family.some(rate => rate.secondsPerUnit != null) ? 'Review candidate family rate' : null,
          !exactRate.valid && references.length ? 'Review imported reference' : null,
          isProduction ? 'Confirm historical quantity basis' : null
        ].filter(Boolean).join(' · ');
        const candidateWarnings = rate => ({ ...rate, warnings: quality(rate, oldDate) });
        const phases = unique([...row.steps].map(step => phaseByStep[step]));
        flags.push({ id: row.id, name: row.name, sources, phase: phases.length === 1 ? phases[0] : 'Other or Unclassified',
          classification: phases.length === 1 ? 'Existing checklist category' : 'No single existing phase classification',
          mapping: [...row.mapping], exact: exactRate, family: family.map(candidateWarnings),
          taskWide: taskWide && candidateWarnings(taskWide), references, warnings, priority, requirement, alternative: Boolean(alternative),
          historicalBasis: 'Unconfirmed', taskBasis: 'Unconfirmed', statuses, action });
      }
      const identified = flags.filter(req => req.requirement);
      if (isProduction && !identified.length) warnings.add('No identifiable production requirements');
      if (isProduction && !mappedSteps.size) warnings.add('No product-specific checklist timing rules');
      const outputRows = outputByItem.get(item?.id) || [];
      return { id: item?.id ?? null, name, kind, brand: item?.production_company || unique(entries.flatMap(entry => [
        ...entry.brands, ...(config.hijnxBatchOptions.includes(entry.name) ? ['Hijnx'] : []),
        ...(config.sbBatchOptions.includes(entry.name) ? ['Snackbar'] : [])])).join(' / ') || '',
        batchSize, batchSource: item?.master_source_file || null, batchBasis: isProduction ? 'Unconfirmed' : 'Not applicable',
        alternateNames: displayAliases.get(item?.id) || [], calendarNames: entries.map(entry => entry.name), counts,
        candidates: unresolvedEntry?.candidates || [], families: familyGroups.map(pool => pool.name), warnings: [...warnings],
        productMapping: !item || [...warnings].some(warning => /alias|ambiguous|calendar label|alternate-name/i.test(warning)),
        incomplete: isProduction && (!identified.length || !staticTemplates.length || flags.some(req => req.mapping.length)),
        historyRecords: observed.reduce((sum, row) => sum + row.records, 0), actual: actualByItem.get(item?.id) || null,
        output: { bases: outputRows.filter(row => row.kind !== 'plan'), targetBases: outputRows.filter(row => row.kind === 'plan') },
        profile: profiles.get(item?.id) || null,
        requirements: flags.sort((a,b) => a.priority - b.priority || a.name.localeCompare(b.name)) };
    }

    if (target.itemId) {
      const item = itemsById.get(target.itemId);
      return item ? makeProduct(item, entriesByItem.get(item.id) || []) : null;
    }
    const products = [...items.map(item => makeProduct(item, entriesByItem.get(item.id) || [])),
      ...unresolved.map(entry => makeProduct(null, [entry.entry], entry))];
    if(target.portfolio) return products;
    const manufacturing = products.filter(product => product.kind === 'Manufacturing');
    const identified = manufacturing.flatMap(product => product.requirements.filter(row => row.requirement));
    const allTasks = manufacturing.flatMap(product => product.requirements);
    const summary = {
      'Manufacturing products': manufacturing.length,
      'Products with timer records': manufacturing.filter(product => product.historyRecords).length,
      'Products without timer records': manufacturing.filter(product => !product.historyRecords).length,
      'Identified requirement candidates': identified.length,
      'With exact timing': identified.filter(row => row.exact.secondsPerUnit != null).length,
      'Without exact timing': identified.filter(row => row.exact.secondsPerUnit == null).length,
      'With alternative candidates': identified.filter(row => row.alternative).length,
      'Product mappings to review': products.filter(product => product.productMapping).length,
      'Task mappings to review': allTasks.filter(row => row.mapping.length).length,
      'Requirements with unconfirmed quantity bases': identified.length,
      'Products with unresolved requirement sources': manufacturing.filter(product => product.incomplete).length,
      'Task rows with data quality warnings': allTasks.filter(row => row.warnings.length).length
    };
    const selected = products.flatMap(product => {
      const tags = [product.name, ...product.calendarNames, ...product.alternateNames];
      if (filter.scope && filter.scope !== 'all' && key(product.kind) !== key(filter.scope)) return [];
      if (filter.product && !tags.some(name => key(name).includes(key(filter.product)))) return [];
      if (filter.brand && key(product.brand) !== key(filter.brand)) return [];
      const productMatch = !filter.q || tags.some(name => key(name).includes(key(filter.q)));
      const requirements = product.requirements.filter(row => {
        if (!productMatch && !key(row.name).includes(key(filter.q))) return false;
        if (filter.task && !key(row.name).includes(key(filter.task))) return false;
        if (filter.phase && row.phase !== filter.phase) return false;
        return {
          missing: row.exact.secondsPerUnit == null, mapping: product.productMapping || row.mapping.length,
          basis: product.batchBasis === 'Unconfirmed', alternative: row.alternative, quality: row.warnings.length
        }[filter.issue] ?? true;
      });
      const includeEmpty = productMatch && !filter.task && !filter.phase && (!filter.issue ||
        (filter.issue === 'mapping' && product.productMapping) || (filter.issue === 'basis' && product.batchBasis === 'Unconfirmed'));
      return requirements.length || includeEmpty ? [{ ...product, requirements }] : [];
    }).sort((a,b) => a.name.localeCompare(b.name) || (a.id ?? 0) - (b.id ?? 0));
    if (asCsv) return makeCsv(selected);
    const pageSize = 20;
    const worklist = selected.filter(product => product.batchBasis === 'Unconfirmed').flatMap(product => [
      ...(product.productMapping ? [{ product: product.name, action: 'Resolve product mapping', priority: 0 }] : []),
      ...(!product.batchSize ? [{ product: product.name, action: 'Confirm default batch quantity and basis', priority: 2 }] : []),
      ...(!product.requirements.some(row => row.requirement) ? [{ product: product.name, action: 'Confirm production requirements', priority: 2 }] : []),
      ...product.requirements.map(row => ({ product: product.name, task: row.name, action: row.action, priority: row.priority }))
    ]).sort((a,b) => a.priority - b.priority).slice(0, 15);
    return { summary, selected: selected.length, page: filter.page, pageSize, worklist, filter,
      brands: unique(products.map(product => product.brand).filter(Boolean)).sort(),
      products: selected.slice((filter.page - 1) * pageSize, filter.page * pageSize),
      integrity: { calendarIssues, orphanAssignments: orphanAssignments.length,
        orphanRecords: orphanLogs.reduce((sum, row) => sum + row.records, 0),
        missingItem: orphanLogs.filter(row => row.item_id == null).reduce((sum, row) => sum + row.records, 0),
        missingTask: orphanLogs.filter(row => row.task_id == null).reduce((sum, row) => sum + row.records, 0),
        orphanIDs: orphanLogs.filter(row => (row.item_id != null && row.matched_item == null) ||
          (row.task_id != null && row.matched_task == null)).slice(0, 20).map(row => ({
          item: row.item_id, task: row.task_id, records: row.records,
          orphanItem: row.item_id != null && row.matched_item == null, orphanTask: row.task_id != null && row.matched_task == null
        })) } };
  }

  function register(app) {
    for (const csv of [false, true]) {
      app.get('/admin/production-readiness' + (csv ? '.csv' : ''), async (req, res) => {
        if (!requireAdmin(req, res)) return;
        res.set('Cache-Control', 'no-store');
        try {
          const result = await inspect(req.query, csv);
          if (csv) res.attachment('production-data-readiness.csv').type('text/csv').send(result);
          else res.json(result);
        } catch (error) {
          if (!error.status) console.error('Production data readiness:', error.message);
          res.status(error.status || 500).json({ message: error.status ? error.message :
            'A data source could not be read. Historical coverage is unavailable.' });
        }
      });
    }
  }
  return { inspect, register };
};
