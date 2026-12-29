const { randomUUID, createHash } = require('node:crypto');
const { uuid } = require('./production-identity');
const { centralDay } = require('./production-labor');
const config = require('./production-requirement-config');
const forecast = require('./production-forecast');
const processes=require('./standard-processes');
const { groupingSuggestions } = require('./production-grouped-tasks');
const calendar = require('../public/production-calendar-config');
const { fail, text, amount, date, id, rateFingerprint } = config;
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const normalized = value => String(value || '').trim().toLowerCase();
const nonproduction = new Set([...calendar.nonProductionBatchItemNames].map(normalized));
const profileQuery = `SELECT v.*, CASE WHEN EXISTS (
  SELECT 1 FROM production_profile_events e WHERE e.version_id = v.id AND e.action = 'archive'
) THEN 'archived' ELSE v.status END AS visible_status FROM production_profile_versions v`;

module.exports = function createRequirements({ allSql, getSql, runSql, withTransaction, readiness, requireAdmin, planningRates,measurementReadiness=async()=>[], clock = () => new Date() }) {
  async function initialize() {
    await runSql(`CREATE TABLE IF NOT EXISTS production_profiles (
      id TEXT PRIMARY KEY, item_id INTEGER NOT NULL UNIQUE, created_at TEXT NOT NULL
    )`);
    await runSql(`CREATE TABLE IF NOT EXISTS production_profile_versions (
      id TEXT PRIMARY KEY, profile_id TEXT NOT NULL REFERENCES production_profiles(id), item_id INTEGER NOT NULL,
      product_name TEXT NOT NULL, version INTEGER NOT NULL, status TEXT NOT NULL CHECK (status IN ('draft','published','archived')),
      revision INTEGER NOT NULL, effective_date TEXT, source_version_id TEXT REFERENCES production_profile_versions(id),
      config_json TEXT NOT NULL, requirements_json TEXT NOT NULL, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, published_at TEXT,
      UNIQUE(profile_id, version)
    )`);
    await runSql(`CREATE UNIQUE INDEX IF NOT EXISTS production_profile_one_draft
      ON production_profile_versions(profile_id) WHERE status = 'draft'`);
    await runSql(`CREATE INDEX IF NOT EXISTS production_profile_item ON production_profile_versions(item_id,version)`);
    await runSql(`CREATE TABLE IF NOT EXISTS production_profile_events (
      id TEXT PRIMARY KEY, version_id TEXT NOT NULL REFERENCES production_profile_versions(id), revision INTEGER NOT NULL,
      request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, action TEXT NOT NULL, actor TEXT NOT NULL,
      recorded_at TEXT NOT NULL, reason TEXT NOT NULL, snapshot_json TEXT NOT NULL
    )`);
    await runSql(`CREATE INDEX IF NOT EXISTS production_profile_event_version ON production_profile_events(version_id,revision)`);
    await runSql(`CREATE UNIQUE INDEX IF NOT EXISTS production_profile_archive_once ON production_profile_events(version_id) WHERE action = 'archive'`);
    await runSql(`CREATE TRIGGER IF NOT EXISTS production_profile_final_immutable BEFORE UPDATE ON production_profile_versions
      WHEN OLD.status <> 'draft' BEGIN SELECT RAISE(ABORT,'Final production profile is immutable'); END`);
    await runSql(`CREATE TRIGGER IF NOT EXISTS production_profile_no_delete BEFORE DELETE ON production_profile_versions
      BEGIN SELECT RAISE(ABORT,'Production profile history is retained'); END`);
    for (const operation of ['UPDATE','DELETE']) {
      await runSql(`CREATE TRIGGER IF NOT EXISTS production_profile_events_no_${operation.toLowerCase()} BEFORE ${operation} ON production_profile_events
        BEGIN SELECT RAISE(ABORT,'Production profile audit history is retained'); END`);
    }
  }

  function versionFrom(row) {
    if (!row) return null;
    const { config_json, requirements_json, visible_status, ...record } = row;
    return { ...record, status: visible_status, config: JSON.parse(config_json), requirements: JSON.parse(requirements_json) };
  }

  async function find(versionId, tx) {
    if (!uuid(versionId)) throw fail('Choose a production profile version.');
    const version = versionFrom(await getSql(profileQuery + ' WHERE v.id = ?', [versionId], tx));
    if (!version) throw fail('Production profile version not found.', 404);
    return version;
  }

  function response(version, operationalIssue = () => null) {
    const review = config.review(version, true);
    for (const req of version.requirements) {
      const issue = req.disposition === 'included' && operationalIssue(req);
      if (!issue) continue;
      review.forecast.push(req.name + ' · ' + issue);
      review.forecastReady = false;
      if (req.approval&&!config.retiredStandardRate(version.config,req.approval)) {
        review.approved--;
        review.missingRates++;
        if (version.status === 'draft') review.errors.push(req.name + ' · ' + issue);
      }
    }
    return { ...version, review };
  }

  async function summaries() {
    const [rows, issue, rateContext] = await Promise.all([allSql(profileQuery + ' ORDER BY v.version DESC'), groupingIssue(),planningRates?.context()]);
    const versions = rows.map(versionFrom);
    const byItem = new Map();
    const today = centralDay(clock());
    for (const version of versions) {
      if (!byItem.has(version.item_id)) byItem.set(version.item_id, []);
      byItem.get(version.item_id).push(version);
    }
    return new Map([...byItem].map(([itemId, stored]) => {
      const draft = stored.find(row => row.status === 'draft');
      const published = stored.filter(row => row.status === 'published').sort((a,b) =>
        b.effective_date.localeCompare(a.effective_date) || b.version - a.version);
      const current = published.find(row => row.effective_date <= today);
      const next = published.filter(row => row.effective_date > today).at(-1);
      const latest = current || draft || next || stored[0];
      const effective=planningRates?.resolveVersion(latest,rateContext,latest.config.batchQuantity)||latest;
      const { review } = response(effective, issue);
      const borrowed=effective.requirements.filter(row=>row.rateProvenance?.source?.startsWith('remote_')).length;
      const replacements=effective.requirements.filter(row=>row.rateProvenance?.source==='accepted_remote_replacement').length;
      return [itemId, { status: latest.status, version: latest.version, versionId: latest.id,
        draft: draft ? { version: draft.version, id: draft.id } : null,
        next: next ? { version: next.version, effectiveDate: next.effective_date } : null,
        effectiveDate: latest.effective_date, confirmedCount: review.confirmedCount, approved: review.approved,
        borrowed,replacements,pendingAverageReviews:rateContext?.entries.filter(row=>row.profileId===latest.id&&row.proposal).length||0,
        missingBases: review.missingBases, missingConversions: review.missingConversions, missingRates: review.missingRates,
        pendingReview: review.pendingReview, pendingQuality: review.pendingQuality,
        forecastReady: Boolean(current && review.forecastReady),
        forecastStatus: !current ? latest.status === 'published' ? 'Published, not yet effective' : 'No active published profile' :
          review.forecastReady ? 'Configuration ready for forecasting' : 'Published with forecast gaps'
      }];
    }));
  }

  async function catalog() {
    const [items, tasks, profiles] = await Promise.all([
      allSql('SELECT id,name,production_company AS brand FROM items ORDER BY name, id'),
      allSql('SELECT id,name FROM tasks ORDER BY name,id'), summaries()
    ]);
    const suggestions = groupingSuggestions(tasks);
    return { items: items.filter(item => !nonproduction.has(normalized(item.name)))
      .map(item => ({ ...item, profile: profiles.get(item.id) || null })), tasks,
      groupingSuggestions: Object.fromEntries(suggestions),
      options: { bases: config.bases, phases: config.phases, conversions: config.conversions,
        rounding: config.roundingRules, labor: config.laborMethods } };
  }

  async function versions(itemId) {
    id(itemId);
    return allSql(`SELECT v.id,v.version,v.revision,v.effective_date,v.created_at,v.updated_at,v.published_at,v.status,
      EXISTS(SELECT 1 FROM production_profile_events e WHERE e.version_id = v.id AND e.action = 'archive') AS archived
      FROM production_profile_versions v WHERE item_id = ? ORDER BY version DESC`, [itemId]);
  }

  async function audit(versionId) {
    await find(versionId);
    return (await allSql(`SELECT action,revision,actor,recorded_at,reason,snapshot_json FROM production_profile_events
      WHERE version_id = ? ORDER BY rowid DESC`, [versionId])).map(({ snapshot_json, ...entry }) => ({
      ...entry, evidence: JSON.parse(snapshot_json).evidence
    }));
  }

  async function mutate(action, key, body, write) {
    if (!uuid(body.requestId)) throw fail('A valid request ID is required.');
    const digest = hash([action,key,body]);
    return withTransaction(async tx => {
      const old = await getSql('SELECT request_hash,snapshot_json FROM production_profile_events WHERE request_id = ?', [body.requestId], tx);
      if (old) {
        if (old.request_hash !== digest) throw fail('This request ID already belongs to a different edit.', 409);
        return JSON.parse(old.snapshot_json).result;
      }
      const now = clock().toISOString();
      const result = await write(tx, now);
      const version = response(result.version);
      await runSql(`INSERT INTO production_profile_events
        (id,version_id,revision,request_id,request_hash,action,actor,recorded_at,reason,snapshot_json) VALUES (?,?,?,?,?,?,?,?,?,?)`,
        [randomUUID(), version.id, version.revision, body.requestId, digest, action, 'admin', now,
          result.reason || '', JSON.stringify({ result: version, evidence: result.evidence || null })], tx);
      return version;
    });
  }

  async function priorReplay(action, target, body) {
    if (!uuid(body.requestId)) throw fail('A valid request ID is required.');
    const prior = await getSql('SELECT request_hash,snapshot_json FROM production_profile_events WHERE request_id = ?', [body.requestId]);
    if (!prior) return null;
    if (prior.request_hash !== hash([action,target,body])) throw fail('This request ID already belongs to a different edit.', 409);
    return JSON.parse(prior.snapshot_json).result;
  }

  const unconfirm = value => value ? { ...value, confirmed: false } : null;
  function copyRequirement(req, options, crossProduct) {
    const copied = { ...req, id: crossProduct ? randomUUID() : req.id,
      disposition: crossProduct && req.disposition !== 'excluded' ? 'suggested' : req.disposition,
      reviewed: crossProduct ? false : req.reviewed, reviewNote: crossProduct ? '' : req.reviewNote, rateState: crossProduct ? 'pending' : req.rateState,
      unresolvedReason: crossProduct ? '' : req.unresolvedReason,
      provenance: [...(req.provenance || []), crossProduct ? 'Copied from another product' : 'Carried into a new version'] };
    if (!crossProduct) return copied;
    return { ...copied,
      taskId: options.mappings ? req.taskId : null, timingTaskId: options.mappings ? req.timingTaskId : null,
      taskBasis: options.bases ? unconfirm(req.taskBasis) : config.profile({}).batchBasis,
      timingBasis: options.bases ? unconfirm(req.timingBasis) : config.profile({}).batchBasis,
      outputBasis: options.bases ? unconfirm(req.outputBasis) : config.profile({}).batchBasis,
      scheduleConversion: options.conversions ? unconfirm(req.scheduleConversion) : null,
      timingConversion: options.conversions ? unconfirm(req.timingConversion) : null,
      handledPieceLabor: false,
      handledConversion: options.conversions ? unconfirm(req.handledConversion) : null,
      outputConversion: options.conversions ? unconfirm(req.outputConversion) : null,
      packagingMaterials: options.conversions ? (req.packagingMaterials || []).map(material => ({
        ...material, basis: unconfirm(material.basis), conversion: unconfirm(material.conversion)
      })) : [],
      labor: options.labor ? req.labor : { method: null, setupSeconds: null, waitingSeconds: null },
      copiedRate: options.rates && req.approval ? { ...req.approval, sourceRequirement: req.id } : null, approval: null
    };
  }

  async function create(itemId, body) {
    id(itemId);
    const replay = await priorReplay('create', itemId, body);
    if (replay) return replay;
    if (!['blank','import','copy','standardized'].includes(body.mode)) throw fail('Choose how to start the draft.');
    const suggested = body.mode === 'import' ? await readiness.inspect({}, false, { itemId }) : null;
    return mutate('create', itemId, body, async (tx, now) => {
      const item = await getSql('SELECT id,name,batch_size FROM items WHERE id = ?', [itemId], tx);
      if (!item || nonproduction.has(normalized(item.name))) throw fail('Choose a manufacturing item.');
      let identity = await getSql('SELECT id FROM production_profiles WHERE item_id = ?', [itemId], tx);
      if (!identity) {
        identity = { id: randomUUID() };
        await runSql('INSERT INTO production_profiles VALUES (?,?,?)', [identity.id,itemId,now], tx);
      }
      if (await getSql("SELECT id FROM production_profile_versions WHERE profile_id = ? AND status = 'draft'", [identity.id], tx)) {
        throw fail('This product already has a draft. Open that draft to continue.', 409);
      }
      const last = await getSql('SELECT MAX(version) AS version FROM production_profile_versions WHERE profile_id = ?', [identity.id], tx);
      const source = body.mode === 'copy' ? await find(body.sourceVersionId, tx) : null;
      if (source?.status === 'draft') throw fail('Copy from a finalized profile version.');
      const cross = source && source.item_id !== itemId;
      const options = body.copy || {};
      const defaults = config.profile({ batchQuantity: item.batch_size > 0 ? item.batch_size : null });
      let settings = defaults;
      let requirements = [];
      if(body.mode==='standardized'){
        const versions=(await allSql(profileQuery+" WHERE v.item_id=? AND v.status<>'draft' ORDER BY v.version DESC",[itemId],tx)).map(versionFrom);
        const earlier=versions.find(processes.standard);
        const previous=earlier||versions[0];
        settings={...defaults,...previous?.config,standardized:true,effectiveDate:null,processConfirmed:false,processReview:''};
        requirements=processes.PROCESSES.map((def,index)=>earlier?.requirements.find(row=>row.processKey===def.key)||{
          ...config.normalizeRequirement({id:randomUUID(),processKey:def.key,name:def.name,phase:def.phase,designation:'required',disposition:'included',
            processDependencies:body.simpleDefaults===true&&index?[{key:processes.PROCESSES[index-1].key,waitHours:0}]:[],labor:{method:'fixed-batch',waitingSeconds:0},
            rateState:'unresolved',unresolvedReason:'Labor estimate not yet available.'}),provenance:['Standard production process'],approval:null});
      }else if (source) {
        if(cross&&processes.standard(source))throw fail('Create a separate standardized draft for this product.');
        settings = !cross ? { ...source.config, effectiveDate: null } : { ...defaults,
          batchQuantity: options.bases ? source.config.batchQuantity : defaults.batchQuantity,
          batchBasis: options.bases ? unconfirm(source.config.batchBasis) : defaults.batchBasis,
          outputBasis: options.bases ? unconfirm(source.config.outputBasis) : defaults.outputBasis,
          notes: options.notes ? source.config.notes : '' };
        requirements = source.requirements.map(req => copyRequirement(req, options, cross));
      } else if (suggested) {
        if (suggested.requirements.length > 150) throw fail('Review the diagnostic list before importing more than 150 suggestions.');
        const validTasks = new Set((await allSql('SELECT id FROM tasks', [], tx)).map(row => row.id));
        requirements = suggested.requirements.map(req => {
          const taskId = validTasks.has(req.id) && !req.mapping.some(message => /multiple task IDs/i.test(message)) ? req.id : null;
          return { ...config.normalizeRequirement({
            id: randomUUID(), name: req.name, taskId, timingTaskId: null, phase: req.phase,
            designation: 'required', disposition: 'suggested'
          }), provenance: req.sources, mappingIssues: req.mapping, diagnosticWarnings: req.warnings, approval: null };
        });
      }
      const versionId = randomUUID();
      await runSql(`INSERT INTO production_profile_versions
        (id,profile_id,item_id,product_name,version,status,revision,effective_date,source_version_id,config_json,requirements_json,created_at,updated_at)
        VALUES (?,?,?,?,?,'draft',1,?,?,?,?,?,?)`,
        [versionId, identity.id, itemId, item.name, (last.version || 0) + 1, settings.effectiveDate, source?.id || null,
          JSON.stringify(settings), JSON.stringify(requirements), now, now], tx);
      return { version: await find(versionId, tx), reason: body.mode, evidence: suggested ? { productWarnings: suggested.warnings } : null };
    });
  }

  function expectDraft(version, revision) {
    if (version.status !== 'draft' || version.revision !== revision) throw fail('Load the current draft revision before editing.', 409);
  }

  async function saveVersion(version, tx, now, status = 'draft') {
    const result = await runSql(`UPDATE production_profile_versions SET revision = revision + 1,status = ?,config_json = ?,
      requirements_json = ?,effective_date = ?,updated_at = ?,published_at = ?
      WHERE id = ? AND revision = ? AND status = 'draft'`,
      [status, JSON.stringify(version.config), JSON.stringify(version.requirements), version.config.effectiveDate,
        now, status === 'published' ? now : null, version.id, version.revision], tx);
    if (result.changes !== 1) throw fail('This draft has changed. Reload it.', 409);
    return find(version.id, tx);
  }

  async function save(versionId, body) {
    return mutate('save', versionId, body, async (tx, now) => {
      const version = await find(versionId, tx);
      expectDraft(version, body.revision);
      if (!Array.isArray(body.requirements) || body.requirements.length > 150 || !body.config) throw fail('Enter a valid profile configuration.');
      const availableTasks = new Set((await allSql('SELECT id FROM tasks', [], tx)).map(row => row.id));
      const old = new Map(version.requirements.map(req => [req.id, req]));
      const seen = new Set();
      const oldBatch = JSON.stringify([version.config.batchQuantity, version.config.batchBasis]);
      const wasStandard=processes.standard(version);
      version.config = config.profile({...body.config,standardized:wasStandard});
      const sameBatch = oldBatch === JSON.stringify([version.config.batchQuantity, version.config.batchBasis]);
      version.requirements = body.requirements.map(value => {
        if (!value || !uuid(value.id) || seen.has(value.id)) throw fail('Each requirement needs a distinct permanent ID.');
        seen.add(value.id);
        const req = config.normalizeRequirement(value);
        if ([req.taskId,req.timingTaskId].some(task => task != null && !availableTasks.has(task))) throw fail('Choose existing catalog tasks.');
        const prior = old.get(req.id);
        req.scheduleConversion = config.bindConversion(req.scheduleConversion, version.config.batchBasis, req.taskBasis, prior?.scheduleConversion);
        req.timingConversion = config.bindConversion(req.timingConversion, req.taskBasis, req.timingBasis, prior?.timingConversion);
        req.handledConversion = config.bindConversion(req.handledConversion, version.config.batchBasis, config.pieceBasis, prior?.handledConversion);
        req.outputConversion = config.bindConversion(req.outputConversion,
          req.outputSource === 'handled' ? config.pieceBasis : req.taskBasis, req.outputBasis, prior?.outputConversion);
        for (const material of req.packagingMaterials) {
          const previous = prior?.packagingMaterials?.find(entry => entry.name === material.name);
          material.conversion = config.bindConversion(material.conversion, req.outputBasis, material.basis, previous?.conversion);
        }
        const unchanged = prior && req.rateState !== 'unresolved' &&
          (sameBatch || config.variable(req.labor.method)) && rateFingerprint(prior) === rateFingerprint(req);
        if (prior?.approval && req.rateState === 'unresolved' && !req.unresolvedReason) {
          throw fail('Record the reason for withdrawing an approval.');
        }
        return { ...req, provenance: prior?.provenance || ['Administrator-defined'], mappingIssues: prior?.mappingIssues || [],
          diagnosticWarnings: prior?.diagnosticWarnings || [],
          copiedRate: prior?.copiedRate || null, approval: unchanged ? prior.approval : null };
      });
      processes.validate(version,[...old.values()]);
      if ([...old.keys()].some(req => !seen.has(req))) throw fail('Exclude saved requirements with a reason to preserve their review history.');
      return { version: await saveVersion(version, tx, now) };
    });
  }

  async function candidates(itemId, taskId, range = {}) {
    id(itemId); id(taskId);
    if (!itemId || !taskId) throw fail('Choose a product and historical timing task.');
    const from = date(range.from), to = date(range.to);
    const product = await readiness.inspect({ from, to }, false, { itemId, taskId });
    const req = product?.requirements.find(row => row.id === taskId);
    if (!req) throw fail('The product or timing task could not be found.', 404);
    const choices = [];
    function push(source, name, seconds, sample, warnings) {
      if (!(seconds > 0 && Number.isFinite(seconds))) return;
      const value = { source, name, seconds, sample, warnings, itemId, taskId, from, to,
        eligibility: source === 'imported' ? 'Imported reference as supplied; historical eligibility is undocumented.' :
          'Ended records with positive finite recorded duration and quantity in selected work dates. Flagged observations retained.' };
      choices.push({ ...value, token: hash(value) });
    }
    push('exact', 'Exact item/task', req.exact.secondsPerUnit, req.exact, req.warnings);
    for (const pool of req.family) push('family', pool.name, pool.secondsPerUnit, pool, pool.warnings);
    push('task-wide', 'Task-wide history', req.taskWide?.secondsPerUnit, req.taskWide, req.taskWide?.warnings || []);
    for (const ref of req.references) push('imported', ref.task_name + ' · ' + (ref.source_file_name || 'Source file unknown'),
      ref.average_seconds_per_unit, ref, [...req.warnings.filter(warning => /imported/.test(warning)),
        'Reference quantity basis and source eligibility require confirmation.']);
    return choices;
  }

  async function assignmentSource(itemId, tx) {
    const item = await getSql('SELECT id,name,batch_size FROM items WHERE id=?', [itemId], tx);
    if (!item || nonproduction.has(normalized(item.name))) throw fail('Choose a manufacturing item.', 404);
    const current = versionFrom(await getSql(profileQuery + ` WHERE v.item_id=? AND v.status='published'
      AND v.effective_date<=? AND NOT EXISTS (SELECT 1 FROM production_profile_events e
        WHERE e.version_id=v.id AND e.action='archive') ORDER BY v.effective_date DESC,v.version DESC LIMIT 1`,
    [itemId, centralDay(clock())], tx));
    const assigned = current ? current.requirements.filter(row=>row.disposition==='included') :
      (await allSql(`SELECT t.id AS taskId,t.name FROM item_task_assignments a JOIN tasks t ON t.id=a.task_id
        WHERE a.item_id=? ORDER BY a.rowid`, [itemId], tx)).map(row=>({...row, id:'task:'+row.taskId}));
    return {item,current,assigned};
  }

  async function assignments(itemId) {
    const {current,assigned} = await assignmentSource(itemId);
    const effective=current&&planningRates?.resolveVersion(current,await planningRates.context(),current.config.batchQuantity);
    const byRequirement=new Map((effective?.requirements||[]).map(row=>[row.id,row]));
    const rows = await Promise.all(assigned.map(async row=>{
      const timingTask = row.timingTaskId ?? row.taskId;
      const history = timingTask ? await candidates(itemId,timingTask) : [];
      const exact = history.find(value=>value.source==='exact');
      const resolved=byRequirement.get(row.id)||row;
      return { key:row.id, name:row.name, taskId:row.taskId, rateProvenance:resolved.rateProvenance??null, resolvedSeconds:resolved.adaptiveRate?resolved.adaptiveRate.fixedSeconds+resolved.adaptiveRate.secondsPerUnit*current.config.batchQuantity:resolved.approval?.seconds??null, historicalSeconds:exact?.seconds ?? null,
        unit:row.timingBasis?.confirmed ? row.timingBasis.unit : null,
        warnings:exact?.warnings || (history.length ? ['Other timing candidates require review.'] : []),
        approvedSeconds:row.approval?.seconds ?? null,
        approvedBasis:row.approval?.basis ?? ({'fixed-batch':'batch','fixed-occurrence':'occurrence','manual':'manual estimate'})[row.approval?.mode],
        designation:row.designation || 'required' };
    }));
    return { versionId:current?.id ?? null, rows, incomplete:!current || !response(effective||current).review.forecastReady };
  }

  async function managementReadiness() {
    const [inventory,diagnostics,groupIssue,rateContext,incompleteMeasurements]=await Promise.all([catalog(),readiness.inspect({},false,{portfolio:true}),groupingIssue(),planningRates?.context(),measurementReadiness()]);
    const evidence=new Map(diagnostics.filter(row=>row.id!=null).map(row=>[row.id,row]));
    const products=await Promise.all(inventory.items.map(async item=>{
      const current=item.profile?.forecastStatus==='No active published profile'||item.profile?.forecastStatus==='Published, not yet effective'
        ?null:item.profile?.versionId?await find(item.profile.versionId):null;
      const resolved=current&&(planningRates?.resolveVersion(current,rateContext,current.config.batchQuantity)||current);
      const required=resolved?.requirements.filter(row=>row.disposition==='included'&&row.designation==='required') || [];
      const review=resolved?response(resolved,groupIssue).review:null;
      const diagnostic=evidence.get(item.id);
      const tasks=required.map(row=>{
        const work=forecast.estimateRequirement(current.config,row,current.config.batchQuantity,1,groupIssue(row));
        const timing=diagnostic?.requirements.find(req=>req.id===(row.timingTaskId??row.taskId));
        return {id:row.id,name:row.name,taskId:row.timingTaskId??row.taskId,ready:work.laborSeconds!=null,
          timing:timing?.exact.secondsPerUnit??null,rateProvenance:work.rateProvenance??null,pendingReplacement:rateContext?.entries.some(entry=>entry.profileId===current.id&&entry.localKey===require('./production-rate-catalog').key(rateContext.location,'requirement',[current.item_id,row.id])&&entry.proposal)||false,issues:[...new Set([...work.issues,...work.outputIssues])]};
      });
      const sufficientlyConfigured=tasks.filter(row=>row.ready).length;
      const issues=[];
      if(!required.length)issues.push(['tasks','No assigned required tasks in an effective profile']);
      if(review?.missingRates)issues.push(['rates','Approved rates missing']);
      if(review?.missingConversions)issues.push(['conversion','Required conversions need review']);
      if(review?.missingBases||!current?.config.batchQuantity)issues.push(['quantity','Quantity information incomplete']);
      if(tasks.some(row=>row.pendingReplacement))issues.push(['rates','Individual average replacement pending']);
      const incompleteCount=incompleteMeasurements.filter(row=>row.itemId===item.id).length;
      if(incompleteCount)issues.push(['quality',incompleteCount+' completed batch(es) require measurement reconciliation']);
      if(tasks.some(row=>row.timing==null&&!row.rateProvenance))issues.push(['timing','Some assigned tasks have no exact timing']);
      if(diagnostic?.productMapping||diagnostic?.requirements.some(req=>req.mapping.length))issues.push(['mapping','Associations need review']);
      if(diagnostic?.requirements.some(req=>req.warnings.length))issues.push(['quality','Historical evidence needs review']);
      const status=required.length&&review?.forecastReady&&sufficientlyConfigured===required.length?'ready':
        required.length?'partial':'not_ready';
      return {id:item.id,name:item.name,brand:item.brand,status,required:required.length,sufficientlyConfigured,
        issues,tasks,incompleteMeasurementBatches:incompleteCount,details:review?[...new Set([...review.errors,...review.forecast])]:[]};
    }));
    return {products};
  }

  async function saveAssignments(itemId, body) {
    return mutate('assign-tasks',itemId,body,async(tx, now)=>{
      const {item,current,assigned}=await assignmentSource(itemId,tx);
      if(processes.standard(current))throw fail('Edit standardized applicability in a new Production Requirements version.');
      if (body.versionId!==(current?.id ?? null)) throw fail('The assigned tasks changed. Reload before saving.',409);
      const keys=body.keys;
      if (!Array.isArray(keys) || keys.length>150 || new Set(keys).size!==keys.length) throw fail('Choose a distinct list of up to 150 tasks.');
      const tasks=new Map((await allSql('SELECT id,name FROM tasks',[],tx)).map(row=>[row.id,row.name]));
      const existing=new Map(assigned.map(row=>[row.id,row]));
      const retainedTasks=new Set(keys.map(key=>existing.get(key)?.taskId).filter(Boolean));
      const usedTasks=new Set();
      const requirements=keys.map(key=>{
        const row=existing.get(key);
        if (row && uuid(key)) {
          if (row.taskId) usedTasks.add(row.taskId);
          return copyRequirement(row,{},false);
        }
        const taskId=typeof key==='string' && /^task:[1-9]\d*$/.test(key) ? Number(key.slice(5)) : null;
        if (!tasks.has(taskId) || usedTasks.has(taskId) || (!row && retainedTasks.has(taskId))) throw fail('Choose distinct existing tasks.');
        usedTasks.add(taskId);
        return {...config.normalizeRequirement({id:randomUUID(),name:tasks.get(taskId),taskId,timingTaskId:taskId,
          phase:'Other or Unclassified',designation:'required',disposition:'included'}),
          provenance:['Assigned in Production Requirements'],approval:null};
      });
      if (current) requirements.push(...current.requirements.filter(row=>row.disposition!=='included'));
      let identity=await getSql('SELECT id FROM production_profiles WHERE item_id=?',[itemId],tx);
      if (!identity) {
        identity={id:randomUUID()};
        await runSql('INSERT INTO production_profiles VALUES (?,?,?)',[identity.id,itemId,now],tx);
      }
      const last=await getSql('SELECT MAX(version) AS version FROM production_profile_versions WHERE profile_id=?',[identity.id],tx);
      const versionId=randomUUID(), effectiveDate=centralDay(clock());
      const settings={...(current?.config ?? config.profile({batchQuantity:item.batch_size>0 ? item.batch_size : null})),effectiveDate};
      await runSql(`INSERT INTO production_profile_versions
        (id,profile_id,item_id,product_name,version,status,revision,effective_date,source_version_id,config_json,requirements_json,created_at,updated_at,published_at)
        VALUES (?,?,?,?,?,'published',1,?,?,?,?,?,?,?)`,
      [versionId,identity.id,itemId,item.name,(last.version || 0)+1,effectiveDate,current?.id || null,
        JSON.stringify(settings),JSON.stringify(requirements),now,now,now],tx);
      return {version:await find(versionId,tx),reason:'Ordered task assignments updated'};
    });
  }

  async function approve(versionId, body) {
    const replay = await priorReplay('approve', versionId, body);
    if (replay) return replay;
    const before = await find(versionId);
    expectDraft(before, body.revision);
    const initial = before.requirements.find(req => req.id === body.requirementId);
    if (!initial) throw fail('Requirement not found.', 404);
    const reason = text(body.reason, 1000);
    if (!reason) throw fail('Enter an approval reason.');
    if (!initial.labor.method || initial.disposition !== 'included') throw fail('Include the requirement and configure its labor method before approving.');
    const variable = config.variable(initial.labor.method);
    if (variable) {
      if (initial.handledPieceLabor) config.validatePieceLabor(before.config, initial);
      const issue = await groupingIssue();
      const warning = issue(initial);
      if (warning) throw fail(warning);
      if (!initial.timingBasis.confirmed || !initial.taskBasis.confirmed) throw fail('Confirm required and historical rate quantity bases.');
      if (initial.timingBasis.unit !== initial.taskBasis.unit || initial.timingConversion) {
        config.calculated(initial.timingConversion, 1, initial.taskBasis, initial.timingBasis, true);
      }
    }
    if(body.source==='mapped'||(processes.standard(before)&&body.source!=='manual'))throw fail('Legacy historical timing is a separate reference. Use manual estimates or verified standardized measured averages.');
    let candidate;
    if (body.source === 'manual') {
      if (body.estimate !== true) throw fail('Explicitly designate the manual value as an estimate.');
      candidate = { source: 'manual', seconds: amount(body.seconds), eligibility: 'Administrator estimate', warnings: [],
        name: 'Manual estimate', sample: null, from: null, to: null };
    } else {
      if (!variable || !initial.timingTaskId) throw fail('A historical approval requires a mapped timing task and quantity-based labor method.');
      const available = await candidates(before.item_id, initial.timingTaskId, body);
      candidate = available.find(rate => rate.token === body.token && rate.source === body.source);
      if (!candidate) throw fail('Candidate evidence has changed or is unavailable. Reload the rates.', 409);
    }
    const warnings = [...new Set([...candidate.warnings, ...(processes.standard(before)?[]:initial.mappingIssues || [])])];
    const acknowledgment = text(body.acknowledgment, 1000);
    if (warnings.length && (body.acknowledged !== true || !acknowledgment)) {
      throw fail('Acknowledge diagnostic warnings and record how they were reviewed.');
    }
    return mutate('approve', versionId, body, async (tx, now) => {
      const version = await find(versionId, tx);
      expectDraft(version, body.revision);
      const req = version.requirements.find(row => row.id === initial.id);
      const previous = req.approval;
      req.approval = { ...candidate, warnings, acknowledgment, reason, approvedAt: now, actor: 'admin',
        itemId: version.item_id, taskId: req.taskId, timingTaskId: req.timingTaskId,
        basis: variable ? req.timingBasis.unit : null, mode: variable ? 'seconds-per-unit' : req.labor.method,
        estimate: ['manual','mapped'].includes(candidate.source), versionId, profileVersion: version.version, revision: version.revision + 1 };
      req.rateState = 'pending';
      req.unresolvedReason = '';
      return { version: await saveVersion(version, tx, now), reason,
        evidence: { requirementId: req.id, previous, approved: req.approval } };
    });
  }

  async function publish(versionId, body) {
    return mutate('publish', versionId, body, async (tx, now) => {
      const version = await find(versionId, tx);
      expectDraft(version, body.revision);
      const reason = text(body.reason, 1000);
      if (!reason) throw fail('Enter a publication reason.');
      processes.validate(version);
      if(!processes.standard(version)){
        const prior=await allSql("SELECT config_json FROM production_profile_versions WHERE item_id=? AND status='published'",[version.item_id],tx);
        if(prior.some(row=>JSON.parse(row.config_json).standardized))throw fail('Publish a standardized process version for this product.');
      }
      const summary = config.review(version, true);
      if (summary.errors.length) throw Object.assign(fail('Resolve the publication validation issues.'), { issues: summary.errors });
      const item = await getSql('SELECT id,name FROM items WHERE id = ?', [version.item_id], tx);
      if (!item || nonproduction.has(normalized(item.name))) throw fail('The product is no longer available for manufacturing.');
      const tasks = new Set((await allSql('SELECT id FROM tasks', [], tx)).map(task => task.id));
      if (version.requirements.some(req => req.disposition === 'included' && [req.taskId,req.timingTaskId].some(task => task != null && !tasks.has(task)))) {
        throw fail('Resolve catalog tasks that are no longer available.');
      }
      const issue = await groupingIssue(tx);
      if (version.requirements.some(req => req.disposition === 'included' && req.approval && issue(req))) {
        throw fail('Review and reapprove the Counting or Bagging labor basis, or explicitly leave that rate unresolved.');
      }
      const finalized = await saveVersion(version, tx, now, 'published');
      return { version: finalized, reason, evidence: summary };
    });
  }

  async function archive(versionId, body) {
    return mutate('archive', versionId, body, async (tx, now) => {
      const version = await find(versionId, tx);
      if (version.revision !== body.revision || version.status === 'archived') throw fail('Reload the current version before archiving.', 409);
      const reason = text(body.reason, 1000);
      if (!reason) throw fail('Enter an archive reason.');
      const archived = version.status === 'draft' ? await saveVersion(version, tx, now, 'archived') : { ...version, status: 'archived' };
      return { version: archived, reason };
    });
  }

  async function preview(versionId, body) {
    const version = await find(versionId);
    const resolved=planningRates?.resolveVersion(version,await planningRates.context(),body.batchQuantity)||version;
    const requirement = resolved.requirements.find(req => req.id === body.requirementId);
    if (!requirement) throw fail('Requirement not found.', 404);
    const issue = await groupingIssue();
    return forecast.estimateRequirement(version.config, requirement, body.batchQuantity, body.occurrences ?? 1, issue(requirement));
  }

  async function groupingIssue(tx) {
    const suggestions = groupingSuggestions(await allSql('SELECT id,name FROM tasks', [], tx));
    return req => config.variable(req.labor.method) && !req.handledPieceLabor &&
      (suggestions.has(req.taskId) || suggestions.has(req.timingTaskId))
      ? 'Review and confirm individual pieces handled for this Counting or Bagging labor estimate.' : null;
  }

  async function forecastPreview(versionId, body) {
    return calculateForecast(await find(versionId), body);
  }

  async function calculateForecast(version, body, tx) {
    if (!version.published_at) throw fail('Publish this version before previewing a batch forecast.');
    const issue = await groupingIssue(tx);
    const resolved=planningRates?.resolveVersion(version,await planningRates.context(tx),body.batchQuantity,body.batchId)||version;
    const estimate=forecast.estimateBatch(resolved, body.batchQuantity, body.apply, body.occurrences, issue, body.skip);
    return planningRates?{...estimate,rateResolutionRevision:planningRates.reviewRevision(estimate)}:estimate;
  }

  async function standardizedProfiles(day=centralDay(clock()),tx,includeAll=false){
    date(day,false);
    const rows=(await allSql(profileQuery+` WHERE v.status='published' AND v.effective_date<=? AND NOT EXISTS (SELECT 1 FROM production_profile_events e WHERE e.version_id=v.id AND e.action='archive') ORDER BY v.effective_date DESC,v.version DESC`,[day],tx)).map(versionFrom);
    if(includeAll)return rows.filter(processes.standard);
    const current=new Map();for(const row of rows)if(processes.standard(row)&&!current.has(row.item_id))current.set(row.item_id,row);
    return [...current.values()];
  }
  async function planningProfile(version,quantity=version.config.batchQuantity){
    return planningRates?.resolveVersion(version,await planningRates.context(),quantity)||version;
  }
  async function planningTaskRates(){
    if(!planningRates)return [];
    const context=await planningRates.context(),issue=await groupingIssue(),rows=await allSql(profileQuery+` WHERE v.status='published' AND v.effective_date<=? AND NOT EXISTS (SELECT 1 FROM production_profile_events e WHERE e.version_id=v.id AND e.action='archive') ORDER BY v.effective_date DESC,v.version DESC`,[centralDay(clock())]);
    const items=new Set(),result=[];
    for(const row of rows){if(items.has(row.item_id))continue;items.add(row.item_id);const version=versionFrom(row);
      for(const [taskId,rate] of planningRates.legacyRates({...version,requirements:version.requirements.filter(req=>!issue(req))},context))result.push({itemId:row.item_id,taskId,rate});}
    return result;
  }
  function register(app) {
    const root = '/admin/production-requirements';
    const route = (method, path, get) => app[method](root + path, async (req,res) => {
      if (!requireAdmin(req,res)) return;
      res.set('Cache-Control','no-store');
      try { res.json(await get(req)); }
      catch (error) {
        if (!error.status) console.error('Production requirements:', error.message);
        res.status(error.status || 500).json({ message: error.status ? error.message : 'Production requirements could not be read or saved.',
          issues: error.issues });
      }
    });
    route('get', '', catalog);
    route('get','/readiness-summary',managementReadiness);
    route('get', '/items/:item/assignments', req => assignments(Number(req.params.item)));
    route('post', '/items/:item/assignments', req => saveAssignments(Number(req.params.item),req.body || {}));
    route('get', '/items/:item/versions', req => versions(Number(req.params.item)));
    route('post', '/items/:item/versions', async req => {
      const body=req.body||{};
      if(body.mode!=='standardized'&&(body.mode!=='copy'||!processes.standard(await find(body.sourceVersionId))))throw fail('Create a standardized production profile. Historical profiles remain available for reference.',409);
      return create(Number(req.params.item),body);
    });
    route('get', '/versions/:version', async req => response(await find(req.params.version), await groupingIssue()));
    route('get', '/versions/:version/audit', req => audit(req.params.version));
    route('get','/versions/:version/configuration-preview',async req=>{
      const version=await find(req.params.version);
      const issue=await groupingIssue();
      const quantity=req.query.quantity===undefined?version.config.batchQuantity:config.amount(Number(req.query.quantity));
      const resolved=planningRates?.resolveVersion(version,await planningRates.context(),quantity)||version;
      return forecast.estimateBatch(resolved,quantity,[],{},issue,[]);
    });
    route('put', '/versions/:version', async req => {if(!processes.standard(await find(req.params.version)))throw fail('Historical profiles are retained for reference.',409);return save(req.params.version,req.body||{});});
    route('post', '/versions/:version/approve', async req => {if(!processes.standard(await find(req.params.version)))throw fail('Historical profiles are retained for reference.',409);return approve(req.params.version,req.body||{});});
    route('post', '/versions/:version/publish', async req => {if(!processes.standard(await find(req.params.version)))throw fail('Publish a standardized production profile.',409);return publish(req.params.version,req.body||{});});
    route('post', '/versions/:version/archive', req => archive(req.params.version, req.body || {}));
    route('post', '/versions/:version/preview', req => preview(req.params.version, req.body || {}));
    route('post', '/versions/:version/forecast-preview', async req => {if(!processes.standard(await find(req.params.version)))throw fail('Legacy timing is available in the Historical Labor Calculator. Use standardized requirements for forecasting.',409);return forecastPreview(req.params.version,req.body||{});});
    route('get', '/items/:item/rates/:task', req => candidates(Number(req.params.item), Number(req.params.task), req.query));
  }
  return { initialize, register, summaries, catalog, versions, audit, find, create, save, candidates, approve, publish, archive, preview,
    forecastPreview, calculateForecast, assignments, saveAssignments,planningTaskRates,planningProfile,standardizedProfiles };
};
