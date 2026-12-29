const { randomUUID, createHash } = require('node:crypto');
const { uuid } = require('./production-identity');
const { fail, text, retiredStandardRate } = require('./production-requirement-config');

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
function usesRetiredStandardLabor(snapshot){
  const rows=snapshot?.estimate?.rows||[];
  if(!snapshot?.batch?.processPlan&&!rows.some(row=>row.processKey))return false;
  const config={standardized:true};
  return rows.some(row=>retiredStandardRate(config,row.approvedRate)||retiredStandardRate(config,row.rateProvenance)||
    retiredStandardRate(config,{source:row.rateProvenance?.originSource})||Boolean(row.mappedContributions?.length));
}
function batchInput(batch) {
  const raw = String(batch.units ?? '').trim();
  const parsed = Number(raw);
  const quantity = /^(?:\d+(?:\.\d*)?|\.\d+)$/.test(raw) && Number.isFinite(parsed) && parsed > 0 && parsed <= 1e12 ? parsed : null;
  return { id: batch.id, itemId: batch.item_id, itemName: batch.item_name, label: batch.label,
    date: batch.date, quantity, ...(batch.processPlan?{processPlan:batch.processPlan}:{}),state: digest([batch.id,batch.item_id,quantity,quantity == null ? raw : null,...(batch.processPlan?[batch.processPlan.profileVersionId]:[])]) };
}

module.exports = function createForecastSnapshots({ allSql, getSql, runSql, withTransaction, labor, requirements, requireAdmin,
  clock = () => new Date() }) {
  async function initialize() {
    await runSql(`CREATE TABLE IF NOT EXISTS production_forecast_snapshots (
      id TEXT PRIMARY KEY, batch_id TEXT NOT NULL, item_id INTEGER NOT NULL,
      profile_version_id TEXT NOT NULL REFERENCES production_profile_versions(id),
      previous_id TEXT UNIQUE REFERENCES production_forecast_snapshots(id),
      revision INTEGER NOT NULL, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
      purpose TEXT NOT NULL, created_at TEXT NOT NULL, engine_version TEXT NOT NULL,
      snapshot_json TEXT NOT NULL, UNIQUE(batch_id, revision)
    )`);
    await runSql(`CREATE UNIQUE INDEX IF NOT EXISTS production_one_forecast_baseline
      ON production_forecast_snapshots(batch_id) WHERE previous_id IS NULL`);
    for (const operation of ['UPDATE','DELETE']) {
      await runSql(`CREATE TRIGGER IF NOT EXISTS production_forecast_no_${operation.toLowerCase()}
        BEFORE ${operation} ON production_forecast_snapshots BEGIN SELECT RAISE(ABORT,'Forecast snapshots are immutable'); END`);
    }
  }

  async function batchById(id, tx) {
    if (!uuid(id)) throw fail('Choose a permanent production batch ID.');
    const result = (await labor.choices(tx, id, { strictProduct:true })).batches[0];
    return result ? batchInput(result) : null;
  }

  async function batches(itemId) {
    if (!Number.isSafeInteger(itemId) || itemId < 1) throw fail('Choose a production item.');
    return (await labor.choices(undefined, undefined, { includeCompleted:true, strictProduct:true })).batches
      .filter(batch => batch.item_id === itemId).map(batchInput);
  }

  function snapshot(row) {
    const { snapshot_json, request_hash, request_id, ...metadata } = row;
    return { ...metadata, ...JSON.parse(snapshot_json) };
  }

  async function history(id) {
    const current = await batchById(id);
    const rows = await allSql('SELECT * FROM production_forecast_snapshots WHERE batch_id = ? ORDER BY revision DESC',[id]);
    return { batch: current, snapshots: rows.map(row => {
      const entry = snapshot(row);
      const legacyTimingRetired=usesRetiredStandardLabor(entry);
      return { ...entry, legacyTimingRetired,reviewNeeded: legacyTimingRetired||!current || entry.batch.state !== current.state };
    }) };
  }

  async function latestFor(ids) {
    if (!ids.length) return [];
    const records = [];
    for (let index = 0; index < ids.length; index += 200) {
      const group = ids.slice(index,index + 200);
      records.push(...await allSql(`SELECT s.* FROM production_forecast_snapshots s
        WHERE s.batch_id IN (${group.map(() => '?').join(',')}) AND s.revision =
          (SELECT MAX(r.revision) FROM production_forecast_snapshots r WHERE r.batch_id = s.batch_id)`,group));
    }
    return records.map(snapshot);
  }

  async function progressHistory(batches) {
    const result=new Map();
    for(let offset=0;offset<batches.length;offset+=150) {
      const group=batches.slice(offset,offset+150);
      const states=new Map(group.map(batch=>[batch.id,batch.state]));
      const rows=await allSql(`SELECT * FROM production_forecast_snapshots WHERE batch_id IN
        (${group.map(()=>'?').join(',')}) ORDER BY batch_id,revision DESC`,group.map(batch=>batch.id));
      for(const row of rows) {
        const record=snapshot(row);
        record.legacyTimingRetired=usesRetiredStandardLabor(record);
        record.reviewNeeded=record.legacyTimingRetired||!states.get(row.batch_id)||states.get(row.batch_id)!==record.batch.state;
        if(!result.has(row.batch_id))result.set(row.batch_id,[]);
        result.get(row.batch_id).push(record);
      }
    }
    return result;
  }

  async function saveOnce(batchId, body) {
    if (!uuid(batchId) || !uuid(body.requestId)) throw fail('Choose a batch and a valid request ID.');
    const requestHash = digest([batchId,body]);
    return withTransaction(async tx => {
      const priorRequest = await getSql('SELECT * FROM production_forecast_snapshots WHERE request_id = ?', [body.requestId], tx);
      if (priorRequest) {
        if (priorRequest.request_hash !== requestHash) throw fail('This request ID already belongs to a different forecast.',409);
        return snapshot(priorRequest);
      }
      const purpose = text(body.purpose,1000);
      if (!purpose) throw fail('Enter a purpose for this forecast.');
      if (!Object.hasOwn(body,'previousId')) throw fail('Explicitly choose an original or revised forecast.');
      const latest = await getSql('SELECT id,revision FROM production_forecast_snapshots WHERE batch_id = ? ORDER BY revision DESC LIMIT 1',[batchId],tx);
      if ((latest?.id ?? null) !== body.previousId) throw fail('The saved forecast has changed. Reload its history before saving.',409);
      const batch = await batchById(batchId,tx);
      if (!batch) throw fail('The permanent batch or its product mapping could not be resolved.',404);
      if (batch.state !== body.batchState) throw fail('The scheduled quantity or batch product has changed. Reload before saving.',409);
      const version = await requirements.find(body.versionId,tx);
      if (version.status !== 'published' || version.item_id !== batch.itemId) throw fail('Select a published profile version for this batch product.');
      if(batch.processPlan?batch.processPlan.profileVersionId!==version.id:version.config.standardized)throw fail('Use the batch’s reviewed production profile. Transition an existing batch before using a standardized profile.',409);
      const { batchBasis } = version.config;
      if (!batchBasis.confirmed || body.basis !== batchBasis.unit) throw fail('Confirm that the calendar quantity uses the selected profile’s scheduled basis.');
      const estimate = await requirements.calculateForecast(version,{ batchId,batchQuantity:batch.quantity, apply:body.apply, skip:body.skip,
        occurrences:body.occurrences },tx);
      if((estimate.rateResolutionRevision||body.rateResolutionRevision)&&estimate.rateResolutionRevision!==body.rateResolutionRevision)
        throw fail('Resolved average evidence changed or has not been reviewed. Calculate the current forecast before saving.',409);
      const warnings = [...estimate.warnings];
      if (version.effective_date > batch.date) warnings.push('The selected profile effective date follows the batch date.');
      const values = { batch, scheduledBasis:batchBasis.unit, actor:'admin', estimate:{ ...estimate,warnings } };
      const row = { id:randomUUID(), batch_id:batchId,item_id:batch.itemId,profile_version_id:version.id,previous_id:body.previousId,
        revision:(latest?.revision || 0) + 1, purpose,created_at:clock().toISOString(),engine_version:estimate.engineVersion };
      await runSql(`INSERT INTO production_forecast_snapshots
        (id,batch_id,item_id,profile_version_id,previous_id,revision,request_id,request_hash,purpose,created_at,engine_version,snapshot_json)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`, [row.id,row.batch_id,row.item_id,row.profile_version_id,row.previous_id,row.revision,
        body.requestId,requestHash,purpose,row.created_at,row.engine_version,JSON.stringify(values)],tx);
      return { ...row,...values };
    });
  }

  async function save(batchId,body){
    for(let attempt=0;attempt<4;attempt++){
      try{return await saveOnce(batchId,body);}catch(error){
        if(attempt===3||!String(error.message).includes('SQLITE_BUSY'))throw error;
        await new Promise(resolve=>setTimeout(resolve,100*(attempt+1)));
      }
    }
  }
  function register(app) {
    const route = (method,path,handler) => app[method]('/admin/production-forecasts' + path,async (req,res) => {
      if (!requireAdmin(req,res)) return;
      res.set('Cache-Control','no-store');
      try { res.json(await handler(req)); }
      catch(error) {
        if (!error.status) console.error('Production forecast snapshots:',error.message);
        res.status(error.status || 500).json({ message:error.status ? error.message : 'Saved production forecasts could not be read or saved.' });
      }
    });
    route('get','/items/:item/batches',req => batches(Number(req.params.item)));
    route('get','/batches/:batch',req => history(req.params.batch));
    route('post','/batches/:batch',async req => {
      const batch=await batchById(req.params.batch);
      if(!batch?.processPlan?.profileVersionId)throw fail('Publish and review a standardized product profile for this batch before saving a new forecast.',409);
      return save(req.params.batch,req.body || {});
    });
  }

  return { initialize, register, batchById, batches, history, progressHistory, latestFor, save };
};
module.exports.batchInput = batchInput;
module.exports.usesRetiredStandardLabor=usesRetiredStandardLabor;
