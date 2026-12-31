const { uuid, batches, generatedTasks } = require('./production-identity');
const { batchInput } = require('./production-forecast-snapshots');
const { date, fail } = require('./production-requirement-config');

function summarizeWorkload(cards) {
  const usable = cards.filter(card => card.activeEstimate||card.estimate&&!card.stale).map(card=>({...card,estimate:card.activeEstimate||card.estimate}));
  const sum = values => {
    const known = values.filter(value => value != null);
    return known.length ? known.reduce((total,value) => total + value,0) : null;
  };
  const incomplete = usable.filter(card => card.estimate.totalLaborSeconds == null).length;
  const stale = cards.filter(card => card.stale&&!card.activeEstimate).length;
  const without = cards.length - usable.length - stale;
  return {
    batches:cards.length,incomplete,stale,without,knownLaborSeconds:sum(usable.map(card => card.estimate.knownLaborSeconds)),
    phases:['Cooking','Processing','Packaging','Other or Unclassified'].map(phase => {
      const rows = usable.flatMap(card => card.estimate.phaseTotals.filter(row => row.phase === phase));
      return { phase, knownLaborSeconds:sum(rows.map(row => row.knownLaborSeconds)),
        partial:Boolean(stale || without || incomplete || rows.some(row => row.unresolved)) };
    })
  };
}

function compact(estimate) {
  return { totalLaborSeconds:estimate.totalLaborSeconds,knownLaborSeconds:estimate.knownLaborSeconds,
    version:estimate.version,phaseTotals:estimate.phaseTotals,...(estimate.processTotals?{processTotals:estimate.processTotals}:{}),unresolved:estimate.unresolved };
}

module.exports = function createCardForecasts({ allSql, calendarRange, parseCalendar, batchAliases, snapshots, requirements,
  labor, evidence, requireAdmin, adaptive }) {
  function productFor(label, items) {
    const candidates = items.filter(item => item.name === label || item.name === batchAliases[label]);
    return candidates.length === 1 ? candidates[0] : null;
  }

  async function products() {
    return allSql("SELECT id,name FROM items WHERE lower(name) NOT IN ('delivery order','swag')");
  }

  async function range(rawFrom, rawTo) {
    const from = date(rawFrom,false), to = date(rawTo,false);
    const days = Math.round((Date.parse(to) - Date.parse(from)) / 86400000) + 1;
    if (days < 1 || days > 42) throw fail('Choose up to 42 calendar days.');
    const [schedule, items, profiles] = await Promise.all([calendarRange(from,to),products(),
      allSql("SELECT DISTINCT item_id FROM production_profile_versions v WHERE status = 'published' AND NOT EXISTS (SELECT 1 FROM production_profile_events e WHERE e.version_id = v.id AND e.action = 'archive')")]);
    const hasProfile = new Set(profiles.map(row => row.item_id));
    const cards = [], owners = new Map();
    for (const row of schedule) for (const entry of batches(parseCalendar(row.tasks))) {
      const batchId = uuid(entry.batch.batch_id) ? entry.batch.batch_id : null;
      const item = items.find(row=>row.id===entry.batch.processPlan?.itemId)||productFor(entry.name,items);
      const input = batchInput({ id:batchId, item_id:item?.id, item_name:item?.name, label:entry.name,
        date:row.schedule_date, units:entry.batch.units,processPlan:entry.batch.processPlan });
      const card = { ...input,itemId:item?.id ?? null,profileAvailable:hasProfile.has(item?.id),estimate:null,stale:false };
      if (!batchId) { cards.push(card); continue; }
      if (owners.has(batchId)) { owners.get(batchId).conflict = true; continue; }
      owners.set(batchId,card);
      cards.push(card);
    }
    const savedRows=await snapshots.latestFor([...owners.keys()]);
    for (const saved of savedRows) {
      const card = owners.get(saved.batch_id);
      card.stale = Boolean(!card.processPlan?.profileVersionId || card.conflict || card.state !== saved.batch.state);
      card.estimate = compact(saved.estimate);
      card.versionId = saved.profile_version_id;
      card.revision = saved.revision;
    }
    if(adaptive){const data=await adaptive.context(),saved=new Map(savedRows.map(row=>[row.batch_id,row]));for(const card of owners.values()){const plan=await adaptive.batchEstimates({id:card.id,item_id:card.itemId,units:card.quantity,processPlan:card.processPlan},data,saved.get(card.id));if(plan)card.activeEstimate=compact(plan);}}
    const dates = {}, weeks = {};
    for (let offset = 0; offset < days; offset++) {
      const day = new Date(Date.parse(from) + offset * 86400000).toISOString().slice(0,10);
      const week = new Date(Date.parse(day) - new Date(day).getUTCDay() * 86400000).toISOString().slice(0,10);
      dates[day] = summarizeWorkload(cards.filter(card => card.date === day));
      if (!weeks[week]) {
        const end = new Date(Date.parse(week) + 6 * 86400000).toISOString().slice(0,10);
        weeks[week] = summarizeWorkload(cards.filter(card => card.date >= week && card.date <= end));
      }
    }
    return { cards:Object.fromEntries([...owners]), dates, weeks };
  }

  async function options(label) {
    if (typeof label !== 'string' || !label.trim() || label.length > 240) throw fail('Choose a calendar product.');
    const item = productFor(label,await products());
    if (!item) return { item:null, versions:[] };
    const rows = (await requirements.versions(item.id)).filter(row => row.status === 'published' && !row.archived);
    const versions = [];
    for (const row of rows) {
      const stored = await requirements.find(row.id);
      if(!stored.config.standardized)continue;
      const profile = requirements.planningProfile?await requirements.planningProfile(stored):stored;
      versions.push({ id:profile.id, version:profile.version, effectiveDate:profile.effective_date,
        basis:profile.config.batchBasis.confirmed ? profile.config.batchBasis.unit : null,
        requirements:profile.requirements.filter(req => req.disposition === 'included').map(req => ({
          id:req.id,name:req.name,processKey:req.processKey??null,designation:req.designation,condition:req.condition,alternative:req.alternative,
          method:req.labor.method,taskId:req.timingTaskId ?? req.taskId,rateProvenance:req.rateProvenance??null,
          issues:[
            ...(!req.approval&&!req.adaptiveRate ? ['Missing approved labor rate'] : []),
            ...(!req.taskBasis.confirmed || (['quantity','setup-plus-quantity'].includes(req.labor.method) && !req.timingBasis.confirmed) ? ['Missing quantity basis'] : []),
            ...(!req.scheduleConversion?.confirmed ? ['Missing quantity conversion'] : []),
            ...(req.mappingIssues?.length ? req.mappingIssues : [])
          ]
        })) });
    }
    return { item, versions };
  }

  async function detail(id) {
    const result = await snapshots.history(id);
    const latest = result.snapshots[0];
    const itemOptions = result.batch ? await options(result.batch.label) : { item:null,versions:[] };
    itemOptions.versions=itemOptions.versions.filter(row=>row.id===result.batch?.processPlan?.profileVersionId);
    let currentPreview = null, previewError = null;
    if (latest?.reviewNeeded && result.batch?.processPlan?.profileVersionId===latest.profile_version_id && result.batch?.itemId === latest.item_id) {
      try {
        currentPreview = await requirements.forecastPreview(latest.profile_version_id,{
          batchId:id,batchQuantity:result.batch.quantity, apply:latest.estimate.apply, skip:latest.estimate.skip,
          occurrences:latest.estimate.occurrences
        });
      } catch (error) { previewError = error.status ? error.message : 'Could not calculate the current preview.'; }
    }
    const activeEstimate=adaptive&&result.batch?await adaptive.batchEstimates({id:result.batch.id,item_id:result.batch.itemId,units:result.batch.quantity,processPlan:result.batch.processPlan},await adaptive.context(),latest):null;
    const scheduledLabor=result.batch?(await calendarRange(result.batch.date,result.batch.date)).flatMap(row=>generatedTasks(parseCalendar(row.tasks)).filter(({task})=>task.batch_id===id&&Array.isArray(task.plannedLaborAllocations)).map(({task})=>({requirementId:task.requirementId,processKey:task.processKey,name:task.text,allocations:task.plannedLaborAllocations}))):[];
    return { ...result, ...itemOptions, currentPreview, previewError,scheduledLabor,activeEstimate:activeEstimate?{...compact(activeEstimate),rows:activeEstimate.rows,scheduledQuantity:activeEstimate.scheduledQuantity,scheduledBasis:activeEstimate.scheduledBasis,warnings:activeEstimate.warnings}:null };
  }

  async function cardSummaries(ids) {
    if (!Array.isArray(ids) || ids.length > 200 || ids.some(id => !uuid(id))) throw fail('Choose up to 200 permanent batch IDs.');
    const wanted = new Set(ids);
    const [choices, saved, profiles] = await Promise.all([
      labor.choices(undefined,undefined,{includeCompleted:true,strictProduct:true}),snapshots.latestFor([...wanted]),
      allSql("SELECT DISTINCT item_id FROM production_profile_versions v WHERE status = 'published' AND NOT EXISTS (SELECT 1 FROM production_profile_events e WHERE e.version_id = v.id AND e.action = 'archive')")
    ]);
    const latest = new Map(saved.map(row => [row.batch_id,row]));
    const published = new Set(profiles.map(row => row.item_id));
    const adaptiveContext=adaptive?await adaptive.context():null;
    return Object.fromEntries(await Promise.all(choices.batches.filter(batch => wanted.has(batch.id)).map(async batch => {
      const input = batchInput(batch), prior = latest.get(batch.id);
      const activeEstimate=adaptiveContext?await adaptive.batchEstimates(batch,adaptiveContext,prior):null;
      return [batch.id,{ ...input,profileAvailable:published.has(input.itemId),
        estimate:prior ? compact(prior.estimate) : null,activeEstimate:activeEstimate?compact(activeEstimate):null,stale:Boolean(prior && (!input.processPlan?.profileVersionId||prior.batch.state !== input.state)) }];
    })));
  }

  async function actual(id) {
    const batch = await snapshots.batchById(id);
    if (!batch) throw fail('The current production batch could not be resolved.',404);
    const [production,attributed] = await Promise.all([labor.batchActual(id,batch.itemId),evidence.attributedBatch(id)]);
    return { ...production, attributed };
  }

  async function preview(body) {
    const { item, versions } = await options(body.label);
    const version = versions.find(row => row.id === body.versionId);
    if (!item || !version) throw fail('Choose a published production profile for this product.');
    if (!version.basis || body.basis !== version.basis) throw fail('Confirm the scheduled quantity basis.');
    return requirements.forecastPreview(version.id,body);
  }

  function register(app) {
    const route = (method,path,handle) => app[method]('/admin/card-forecasts' + path,async (req,res) => {
      if (!requireAdmin(req,res)) return;
      res.set('Cache-Control','no-store');
      try { res.json(await handle(req)); }
      catch(error) {
        if (!error.status) console.error('Card forecasts:',error.message);
        res.status(error.status || 500).json({message:error.status ? error.message : 'Production forecast request failed.'});
      }
    });
    route('get','/range',req => range(req.query.from,req.query.to));
    route('get','/options',req => options(req.query.label));
    route('post','/summaries',req => cardSummaries(req.body?.ids));
    route('post','/preview',req => preview(req.body || {}));
    route('get','/batches/:id',req => detail(req.params.id));
    route('get','/batches/:id/actual',req => actual(req.params.id));
  }
  return { register,range,options,detail,actual,preview,cardSummaries };
};
module.exports.summarizeWorkload = summarizeWorkload;
