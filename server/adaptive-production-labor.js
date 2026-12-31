const {randomUUID,createHash}=require('node:crypto');
const {uuid,batches}=require('./production-identity');
const {PROCESSES,applicable}=require('./standard-processes');
const {estimateRequirement,quantities}=require('./production-forecast');
const {fail,basis}=require('./production-requirement-config');
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const positive=value=>Number.isFinite(value)&&value>0;
const nonnegative=value=>Number.isFinite(value)&&value>=0;
const scopeKey=(unit,keys)=>JSON.stringify([unit,[...keys].sort()]);
// Equivalent standard profiles can change quantities or estimates without
// changing manufacturing scope. Nontrivial work/output conversions or material
// requirements remain distinct from the routine one-unit scope.
function productionScope(unit,keys,version){
  const special=[];
  for(const req of version?.requirements||[]){if(!keys.includes(req.processKey))continue;
    const identityConversion=rule=>!rule||rule.method==='unit'&&rule.factor===1&&rule.rounding==='exact'&&rule.confirmed===true;
    if(req.taskBasis?.unit!==unit||req.outputBasis?.unit&&req.outputBasis.unit!==unit||!identityConversion(req.scheduleConversion)||!identityConversion(req.outputConversion)||req.handledConversion||req.packagingMaterials?.length){
      const conversion=rule=>rule?{method:rule.method,factor:rule.factor,rounding:rule.rounding,confirmed:rule.confirmed}:null;
      special.push([req.processKey,req.taskBasis,req.outputBasis,conversion(req.scheduleConversion),conversion(req.outputConversion),conversion(req.handledConversion),req.packagingMaterials||[]]);
    }
  }
  return special.length?JSON.stringify([unit,[...keys].sort(),special.sort((a,b)=>a[0].localeCompare(b[0]))]):scopeKey(unit,keys);
}
const totalAt=(rate,quantity)=>rate.fixedSeconds+rate.secondsPerUnit*quantity;
const sum=(rows,fn)=>rows.reduce((total,row)=>total+fn(row),0);
function manualProfile(version,req){
  if(req.approval?.source!=='manual'||req.labor.method==='fixed-occurrence'||!positive(version.config.batchQuantity))return null;
  const line=estimateRequirement(version.config,req,version.config.batchQuantity);
  if(!positive(line.laborSeconds))return null;
  return {referenceQuantity:version.config.batchQuantity,fixedSeconds:line.fixedLaborSeconds,secondsPerUnit:line.variableLaborSeconds/version.config.batchQuantity,source:'local_manual',originalSource:'profile',revision:version.id};
}
// A weighted overall measurement is the sum of verified labor / sum of verified
// output. Reconciliation fits the original fixed + variable shape over exactly
// those same quantities, preserving the manual proportions without inventing task measurements.
function currentAllocation(events,keys){
  const allocation=events[keys[0]]?.allocation;
  return allocation&&keys.every(key=>events[key]?.allocation?.id===allocation.id)?allocation:null;
}
function reconcile(manual,samples,keys,allocation=currentAllocation(manual,keys)){
  const rates={...manual},issues=[];
  if(!samples.length)return {rates,issues,sample:null};
  const quantity=sum(samples,row=>row.quantity),seconds=sum(samples,row=>row.seconds);
  const sample={batchCount:samples.length,quantity,seconds,secondsPerUnit:seconds/quantity,batchIds:samples.map(row=>row.batchId),revisions:samples.map(row=>row.id)};
  // A reviewed allocation is the active planning estimate for the evidence
  // reviewed at save time. New evidence reconciles against the revised basis.
  const reviewedAllocation=allocation&&JSON.stringify([...allocation.evidenceRevisions].sort())===JSON.stringify([...sample.revisions].sort());
  if(reviewedAllocation&&!allocation.protectMeasured)return {rates,issues,sample};
  const measured=new Set();
  for(const key of keys){
    const direct=samples.filter(row=>positive(row.processSeconds?.[key]));
    if(!direct.length)continue;
    const base=manual[key];
    const directSeconds=sum(direct,row=>row.processSeconds[key]);
    const directQuantity=sum(direct,row=>row.quantity);
    const denominator=base?sum(direct,row=>totalAt(base,row.quantity)):directQuantity;
    if(!positive(denominator))continue;
    const factor=directSeconds/denominator;
    rates[key]={...(base||{fixedSeconds:0,secondsPerUnit:1,referenceQuantity:directQuantity/direct.length}),fixedSeconds:(base?.fixedSeconds||0)*factor,secondsPerUnit:(base?.secondsPerUnit??1)*factor,source:'local_completed_batch',sample:{batchCount:direct.length,quantity:directQuantity,seconds:directSeconds,batchIds:direct.map(row=>row.batchId),revisions:direct.map(row=>row.id)},original:base||null};
    measured.add(key);
  }
  const remaining=keys.filter(key=>!measured.has(key));
  const measuredTotal=sum(samples,row=>sum([...measured],key=>totalAt(rates[key],row.quantity)));
  const residual=seconds-measuredTotal;
  if(residual< -1e-6||!remaining.length&&Math.abs(residual)>1e-6){issues.push('Measured process averages conflict with overall recorded labor. Review the measurement scopes.');return {rates:manual,issues,sample};}
  if(reviewedAllocation)return {rates,issues,sample};
  if(remaining.some(key=>!manual[key]||!positive(totalAt(manual[key],manual[key].referenceQuantity)))){issues.push('Complete the manual process distribution before reconciling the remaining labor.');return {rates,issues,sample};}
  if(remaining.length){
    const denominator=sum(samples,row=>sum(remaining,key=>totalAt(manual[key],row.quantity)));
    if(!positive(residual)||!positive(denominator)){issues.push('No positive compatible residual labor remains for the unmeasured processes.');return {rates:manual,issues,sample};}
    const factor=residual/denominator;
    for(const key of remaining)rates[key]={...manual[key],fixedSeconds:manual[key].fixedSeconds*factor,secondsPerUnit:manual[key].secondsPerUnit*factor,source:'local_reconciled',original:manual[key],sample};
  }
  return {rates,issues,sample};
}
// Replay immutable estimate and full-batch review events in the current
// compatible scope. Compare rates at the same standard quantity, even when
// the underlying batches or manual reference quantities differ.
function laborComparisons({keys,quantity,initialManual,events,records,currentRates}){
  if(!positive(quantity)||!keys.length)return null;
  const original={...initialManual},manual={...initialManual},latestEvents={},full=new Map();
  const timeline=[...events.map(event=>({time:event.recorded_at,group:event.requestHash||event.id,event})),...records.map(record=>({time:record.recordedAt,group:record.id,record}))].sort((a,b)=>a.time.localeCompare(b.time));
  const eligible=()=>[...full.values()].filter(row=>!row.revoked&&!Object.values(row.remaining||{}).some(hours=>hours>0)&&positive(row.quantity)&&positive(row.seconds));
  let previous=null,lastGroup=null;
  for(const action of timeline){
    if(action.group!==lastGroup){previous=reconcile(manual,eligible(),keys,currentAllocation(latestEvents,keys)).rates;lastGroup=action.group;}
    if(action.event){const event=action.event;latestEvents[event.process_key]=event;if(event.cleared)delete manual[event.process_key];else{manual[event.process_key]=event;if(!original[event.process_key])original[event.process_key]=event;}}
    else full.set(action.record.batchId,action.record);
  }
  const totals=rates=>Object.fromEntries(keys.map(key=>[key,rates?.[key]?totalAt(rates[key],quantity):null]));
  const revision=timeline.at(-1)?.event?.allocation;
  const prior=revision?.previousRates?totals(revision.previousRates):revision?.quantity===quantity&&revision.previous?revision.previous:totals(previous),baseline=totals(original),current=totals(currentRates);
  const latest=[...full.values()].filter(row=>!row.revoked&&positive(row.quantity)&&positive(row.seconds)).sort((a,b)=>b.recordedAt.localeCompare(a.recordedAt))[0];
  if(!latest&&!Object.values(prior).some(value=>value!=null))return null;
  return {previous:prior,original:baseline,current,latestBatch:latest?{batchId:latest.batchId,seconds:latest.seconds,quantity:latest.quantity,unit:latest.unit,recordedAt:latest.recordedAt}:null,adjustedAt:timeline.at(-1)?.time||null,kind:timeline.at(-1)?.event?.allocation?'allocation':'reconciliation'};
}
function sessionFingerprint(sessions){return hash(sessions.map(row=>[row.id,row.revision,row.batch_id,row.item_id,row.employee_id,row.started_at,row.finished_at,row.active_ms,row.status,row.review_status,row.batch_task_id??null]));}
function validateSessions(sessions,batch){
  if(!sessions.length)throw fail('No finalized employee labor has been recorded for this batch.');
  const people=new Map(),ids=new Set();let seconds=0;
  for(const row of sessions){
    const start=Date.parse(row.started_at),end=Date.parse(row.finished_at);
    if(!row.id||ids.has(row.id)||row.item_id!==batch.itemId||row.batch_id!==batch.id||row.status!=='finished'||!['none','corrected'].includes(row.review_status)||!Number.isSafeInteger(row.employee_id)||row.employee_id<1||!Number.isSafeInteger(row.active_ms)||!positive(row.active_ms)||!Number.isFinite(start)||!Number.isFinite(end)||row.active_ms>end-start)throw fail('Resolve open, invalid or pending employee labor before confirming the full record.');
    ids.add(row.id);
    if(batch.processPlan.transition&&row.started_at<(batch.processPlan.transition.recordedAt||''))throw fail('The batch contains pre-transition labor. Its full standardized scope cannot be established.');
    const intervals=people.get(row.employee_id)||[];
    if(intervals.some(([a,b])=>start<b&&end>a))throw fail('Overlapping employee labor must be reconciled first.');
    intervals.push([start,end]);people.set(row.employee_id,intervals);seconds+=row.active_ms/1000;
  }
  return seconds;
}
function create({allSql,getSql,runSql,withTransaction,calendarRows,parseCalendar,findProfile,findBatch,detail,requireAdmin,location,receiptHistory=async()=>[],batchChoices=async()=>[],planningProfile,history,clock=()=>new Date()}){
  async function initialize(){
    await runSql(`CREATE TABLE IF NOT EXISTS production_adaptive_estimate_events(id TEXT PRIMARY KEY,item_id INTEGER NOT NULL,process_key TEXT NOT NULL,scope TEXT NOT NULL,batch_id TEXT NOT NULL,recorded_at TEXT NOT NULL,payload TEXT NOT NULL)`);
    await runSql(`CREATE INDEX IF NOT EXISTS production_adaptive_estimate_scope ON production_adaptive_estimate_events(item_id,scope,batch_id,process_key,recorded_at)`);
    await runSql(`CREATE TABLE IF NOT EXISTS production_full_labor_events(id TEXT PRIMARY KEY,batch_id TEXT NOT NULL,item_id INTEGER NOT NULL,recorded_at TEXT NOT NULL,payload TEXT NOT NULL)`);
    await runSql(`CREATE INDEX IF NOT EXISTS production_full_labor_batch ON production_full_labor_events(batch_id,recorded_at)`);
    await runSql(`CREATE TABLE IF NOT EXISTS production_adaptive_product_settings(id TEXT PRIMARY KEY,item_id INTEGER NOT NULL,recorded_at TEXT NOT NULL,payload TEXT NOT NULL)`);
    await runSql(`CREATE INDEX IF NOT EXISTS production_adaptive_product_settings_item ON production_adaptive_product_settings(item_id,recorded_at)`);
    for(const table of ['production_adaptive_estimate_events','production_full_labor_events','production_adaptive_product_settings'])for(const action of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${action.toLowerCase()} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'Labor evidence history is immutable'); END`);
  }
  const sessionsFor=(id,tx)=>allSql('SELECT * FROM production_labor_effective_sessions WHERE batch_id=? ORDER BY id',[id],tx);
  async function attributionFingerprint(id,tx){
    const [receipts,allocations,links,outputs]=await Promise.all([receiptHistory(id),allSql('SELECT * FROM production_labor_allocation_events WHERE batch_id=? ORDER BY revision',[id],tx),
      allSql(`SELECT l.*,r.id AS review_id,r.snapshot,r.decision,r.allocations FROM production_task_links l JOIN production_labor_effective_sessions s ON s.id=l.session_id LEFT JOIN production_task_link_reviews r ON r.log_id=l.log_id WHERE s.batch_id=? ORDER BY l.log_id,r.recorded_at,r.id`,[id],tx),
      allSql('SELECT * FROM production_output_events WHERE batch_id=? AND batch_task_id IS NULL AND phase IS NULL ORDER BY rowid',[id],tx)]);
    return hash([receipts.flatMap(row=>row.laborEntries||[]),allocations,links,outputs]);
  }
  async function context(tx){
    const [events,records,settings]=await Promise.all([allSql('SELECT * FROM production_adaptive_estimate_events ORDER BY recorded_at,rowid',[],tx),allSql('SELECT * FROM production_full_labor_events ORDER BY recorded_at,rowid',[],tx),allSql('SELECT * FROM production_adaptive_product_settings ORDER BY recorded_at,rowid',[],tx)]);
    const calendar=records.length?await calendarRows():[];
    const owners=new Map();for(const row of calendar)for(const entry of batches(parseCalendar(row.tasks))){const id=entry.batch.batch_id;owners.set(id,owners.has(id)?null:entry.batch);}
    const fullHistory=records.map(row=>({...JSON.parse(row.payload),id:row.id,batchId:row.batch_id,itemId:row.item_id,recordedAt:row.recorded_at}));
    const latest=new Map();for(const record of fullHistory)latest.set(record.batchId,record);
    const full=new Map();
    for(const record of latest.values()){
      const owner=owners.get(record.batchId),plan=owner?.processPlan;
      const profile=plan?.profileVersionId?await findProfile(plan.profileVersionId,tx).catch(()=>null):null;
      const valid=!record.revoked&&plan&&(!plan.profileVersionId||profile)&&plan.profileVersionId===record.profileVersionId&&Number(owner.units)===record.scheduledQuantity&&owner.processPlan.itemId===record.itemId&&productionScope(record.unit,applicable(plan).map(row=>row.key),profile)===record.scope&&sessionFingerprint(await sessionsFor(record.batchId,tx))===record.sessionFingerprint&&await attributionFingerprint(record.batchId,tx)===record.attributionFingerprint;
      full.set(record.batchId,{...record,valid:Boolean(valid),warning:valid?null:'Batch scope or employee labor changed; reconfirm the full record.'});
    }
    return {events:events.map(row=>({...row,...JSON.parse(row.payload)})),full,fullHistory,settings:new Map(settings.map(row=>[row.item_id,{id:row.id,...JSON.parse(row.payload)}]))};
  }
  function resolve({version,plan,itemId,unit,quantity,batchId},data){
    const keys=plan?applicable(plan).map(row=>row.key):version?.requirements.filter(row=>row.disposition==='included').map(row=>row.processKey);
    if(!keys?.length||!itemId||!unit||!positive(quantity))return null;
    const scope=productionScope(unit,keys,version),manual={},latestEvents={},cleared=new Set();
    for(const req of version?.requirements||[])if(keys.includes(req.processKey)){const rate=manualProfile(version,req);if(rate)manual[req.processKey]=rate;}
    for(const event of data?.events||[])if(event.item_id===itemId&&event.scope===scope&&!event.batch_id){latestEvents[event.process_key]=event;if(event.cleared){delete manual[event.process_key];cleared.add(event.process_key);}else{manual[event.process_key]=event;cleared.delete(event.process_key);}}
    const compatible=[...(data?.full?.values()||[])].filter(row=>row.valid&&row.itemId===itemId&&row.scope===scope);
    const samples=compatible.filter(row=>!Object.values(row.remaining||{}).some(hours=>hours>0));
    const allocation=currentAllocation(latestEvents,keys),result=reconcile(manual,samples,keys,allocation);
    if(compatible.length!==samples.length)result.issues.push('Full labor records with additional outstanding work are excluded from the measured average until reconciled.');
    if([...(data?.full?.values()||[])].some(row=>row.itemId===itemId&&row.scope===scope&&!row.valid&&!row.revoked))result.issues.push('A previously confirmed full labor record changed and needs review.');
    if([...(data?.full?.values()||[])].some(row=>row.itemId===itemId&&row.valid&&row.scope!==scope))result.issues.push('Full labor records with different production scopes or units are excluded.');
    for(const event of data?.events||[])if(batchId&&event.batch_id===batchId&&event.item_id===itemId&&event.scope===scope){if(event.cleared){const restored=reconcile(manual,samples,keys,allocation).rates[event.process_key];if(restored)result.rates[event.process_key]=restored;else delete result.rates[event.process_key];}else result.rates[event.process_key]=event;}
    const record=batchId?data?.full?.get(batchId)||null:null;
    const full=record&&record.scope!==scope?{...record,valid:false,warning:'The confirmed labor record has a different quantity basis or production scope.'}:record;
    return {...result,manual,cleared:[...cleared],scope,unit,quantity,keys,full};
  }
  function resolveVersion(version,data,quantity,batchId){
    if(!version?.config?.standardized||!version.config.batchBasis?.confirmed)return version;
    const value=resolve({version,itemId:version.item_id,unit:version.config.batchBasis.unit,quantity,batchId},data);
    if(!value)return version;
    return {...version,requirements:version.requirements.map(req=>{const rate=value.rates[req.processKey];if(req.rateProvenance?.source==='accepted_remote_replacement'&&rate?.source==='local_manual')return req;return rate?{...req,adaptiveRate:rate,rateProvenance:provenance(rate,value)}:value.cleared.includes(req.processKey)?{...req,approval:null,rateProvenance:null}:req;}),adaptiveIssues:value.issues,adaptiveSummary:value.sample};
  }
  function provenance(rate,value){return {source:rate.source||'local_manual',origin:location,label:rate.source==='local_reconciled'?'Reconciled':rate.source==='local_completed_batch'?'Measured':rate.manualRevision?'Manual Revision':'Manual Entry',value:totalAt(rate,value.quantity),sample:rate.sample||null,original:rate.original||null,referenceQuantity:rate.referenceQuantity,fixedSeconds:rate.fixedSeconds,secondsPerUnit:rate.secondsPerUnit,baseline:rate.source==='local_manual'?rate:rate.original||null,evidenceRevision:rate.originalSource==='profile'&&rate.source==='local_manual'?null:hash([rate.id||rate.revision,rate.sample,rate.fixedSeconds,rate.secondsPerUnit]),issues:value.issues};}
  async function historyState(itemId,data,tx,reference={}){
    const config=await productConfiguration(itemId,tx,data),version=reference.version||config.version,plan=reference.plan||config.plan;
    const unit=reference.unit||config.unit,quantity=reference.quantity||config.quantity;
    const value=resolve({version,plan,itemId,unit,quantity,batchId:reference.batchId},data),keys=value?.keys||config.keys;
    const original={};for(const req of version?.requirements||[]){const rate=manualProfile(version,req);if(rate)original[req.processKey]=rate;}
    for(const event of data.events)if(event.item_id===itemId&&event.scope===value?.scope&&!event.batch_id&&!event.cleared&&!original[event.process_key])original[event.process_key]=event;
    const originalTotal=sum(keys,key=>original[key]&&positive(quantity)?totalAt(original[key],quantity):0),allocationTotal=sum(keys,key=>value?.manual[key]?totalAt(value.manual[key],quantity):0);
    const rows=PROCESSES.filter(row=>keys.includes(row.key)).map(row=>{const rate=value?.rates[row.key],manual=value?.manual[row.key];return {key:row.key,name:row.name,seconds:rate?totalAt(rate,quantity):null,source:rate?provenance(rate,value).label:'Missing',fixedSeconds:rate?.fixedSeconds??null,secondsPerUnit:rate?.secondsPerUnit??null,original:original[row.key]?totalAt(original[row.key],quantity):null,originalProportion:original[row.key]&&originalTotal>0?totalAt(original[row.key],quantity)/originalTotal:null,allocationProportion:manual&&allocationTotal>0?totalAt(manual,quantity)/allocationTotal:null};});
    const latest=[...data.full.values()].filter(row=>row.valid&&row.itemId===itemId&&row.scope===value?.scope).sort((a,b)=>b.recordedAt.localeCompare(a.recordedAt))[0];
    return {product:config.product.name,unit,quantity,scope:value?.scope||null,profileId:version?.id||null,rows,sample:value?.sample||null,latestBatch:latest?{batchId:latest.batchId,quantity:latest.quantity,seconds:latest.seconds,unit:latest.unit,recordedAt:latest.recordedAt}:null,issues:value?.issues||[]};
  }
  async function recordChange(tx,{id,itemId,batchId,kind,reason,before,reference,evidence,recordedAt}){
    if(!history)return;
    const after=await context(tx),state=await historyState(itemId,after,tx,reference),prior=await historyState(itemId,before,tx,{...reference,unit:state.unit,quantity:state.quantity});
    await history().record({id,itemId,product:state.product,batchId,kind,reason,before:prior,after:state,evidence,recordedAt,previousContext:before,updatedContext:after},tx);
  }
  async function finishChange(id,result){if(history)void history().captureImpact(id);return result;}
  async function batchEstimates(batch,data,saved=null){
    if(!batch.processPlan||!batch.item_id)return null;
    const version=batch.processPlan.profileVersionId?await findProfile(batch.processPlan.profileVersionId).catch(()=>null):null;
    const quantity=Number(batch.units),keys=applicable(batch.processPlan).map(row=>row.key);
    const units=[...new Set([...data.events.filter(row=>row.item_id===batch.item_id&&(!row.batch_id||row.batch_id===batch.id)&&!row.cleared&&JSON.parse(row.scope)[1].join()===keys.slice().sort().join()).map(row=>JSON.parse(row.scope)[0]),...[...data.full.values()].filter(row=>row.valid&&row.itemId===batch.item_id&&JSON.parse(row.scope)[1].join()===keys.slice().sort().join()).map(row=>row.unit)])];
    const setting=data.settings?.get(batch.item_id);
    const recorded=data.full.get(batch.id);
    const unit=version?.config.batchBasis?.confirmed?version.config.batchBasis.unit:recorded?.valid?recorded.unit:setting?.unit||(units.length===1?units[0]:null);
    const value=resolve({version,plan:batch.processPlan,itemId:batch.item_id,unit,quantity,batchId:batch.id},data);
    if(!value)return null;
    let rows=applicable(batch.processPlan).map(process=>{const rate=value.rates[process.key],seconds=rate?totalAt(rate,quantity):null,requirement=version?.requirements.find(row=>row.id===process.id),output=requirement?quantities(version.config,requirement,quantity):{};return {...output,id:process.id,name:process.name,phase:process.phase,processKey:process.key,processScope:require('./standard-processes').processScope(batch.processPlan.profileVersionId,process,quantity),laborSeconds:seconds,personHours:seconds==null?null:seconds/3600,fixedLaborSeconds:rate?.fixedSeconds??null,variableLaborSeconds:rate?rate.secondsPerUnit*quantity:null,laborBasis:unit,laborQuantity:quantity,adaptiveMissing:!rate&&value.cleared.includes(process.key),rateProvenance:rate?provenance(rate,value):null,issues:seconds==null?['Missing usable labor estimate.',...value.issues]:value.issues};});
    if(saved&&saved.profile_version_id===batch.processPlan.profileVersionId&&saved.batch.quantity===quantity&&saved.item_id===batch.item_id&&!require('./production-forecast-snapshots').usesRetiredStandardLabor(saved))rows=rows.map(row=>row.laborSeconds==null&&!row.adaptiveMissing?saved.estimate.rows.find(line=>line.id===row.id&&line.laborSeconds!=null)||row:row);
    const aggregate=entries=>({knownLaborSeconds:entries.some(row=>row.laborSeconds!=null)?sum(entries,row=>row.laborSeconds||0):null,totalLaborSeconds:entries.every(row=>row.laborSeconds!=null)?sum(entries,row=>row.laborSeconds):null,unresolved:entries.filter(row=>row.laborSeconds==null).length});
    return {...value,rows,scheduledQuantity:quantity,scheduledBasis:unit,...aggregate(rows),pending:[],warnings:value.issues,version:version?.version??null,versionId:version?.id??null,
      phaseTotals:[...new Set(rows.map(row=>row.phase))].map(phase=>({phase,...aggregate(rows.filter(row=>row.phase===phase))})),processTotals:rows.map(row=>({phase:row.name,processKey:row.processKey,...aggregate([row])}))};
  }
  async function saveEstimate(body){
    if(!uuid(body.requestId)||!PROCESSES.some(row=>row.key===body.processKey))throw fail('Choose a standardized process and request identity.');
    let version,plan,itemId,unit;
    if(body.batchId){const batch=await findBatch(body.batchId);if(!batch.processPlan||batch.historical||batch.duplicate||batch.missingCalendar)throw fail('Choose an active standardized batch.');plan=batch.processPlan;itemId=batch.itemId;version=plan.profileVersionId?await findProfile(plan.profileVersionId):null;}
    else{version=await findProfile(body.versionId);if(!version.config.standardized||version.status==='archived')throw fail('Choose a current standardized product profile.');itemId=version.item_id;}
    const keys=plan?applicable(plan).map(row=>row.key):version.requirements.filter(row=>row.disposition==='included').map(row=>row.processKey);
    unit=version?.config.batchBasis?.confirmed?version.config.batchBasis.unit:basis({unit:body.unit,confirmed:true}).unit;
    if(body.unit&&basis({unit:body.unit,confirmed:true}).unit!==unit)throw fail('The entered quantity basis differs from the confirmed profile unit.');
    if(!itemId||!unit||!keys.includes(body.processKey))throw fail('Confirm the product measurement unit and applicable process.');
    const batchId=body.batchOnly===true&&body.batchId?body.batchId:'';
    const referenceQuantity=Number(body.referenceQuantity),fixedSeconds=Number(body.fixedHours)*3600,variableSeconds=Number(body.variableHours)*3600;
    if(!body.clear&&(!positive(referenceQuantity)||!nonnegative(fixedSeconds)||!nonnegative(variableSeconds)||!positive(fixedSeconds+variableSeconds)||referenceQuantity>1e12||fixedSeconds+variableSeconds>360000000))throw fail('Enter a positive reference quantity and manual labor hours.');
    const payload={referenceQuantity,fixedSeconds,secondsPerUnit:variableSeconds/referenceQuantity,source:'local_manual',cleared:body.clear===true,actor:'administrator',requestHash:hash(body)};
    const result=await withTransaction(async tx=>{const previous=await getSql('SELECT payload FROM production_adaptive_estimate_events WHERE id=?',[body.requestId],tx);if(previous){if(JSON.parse(previous.payload).requestHash!==payload.requestHash)throw fail('Request ID already used.',409);return {id:body.requestId};}const before=history?await context(tx):null,now=clock().toISOString();await runSql('INSERT INTO production_adaptive_estimate_events VALUES (?,?,?,?,?,?,?)',[body.requestId,itemId,body.processKey,productionScope(unit,keys,version),batchId,now,JSON.stringify(payload)],tx);await recordChange(tx,{id:body.requestId,itemId,batchId:batchId||null,kind:'manual_estimate',reason:batchId?'Batch-specific planning estimate':'Administrator planning estimate',before,reference:{unit,quantity:positive(referenceQuantity)?referenceQuantity:undefined,...(batchId?{batchId,version,plan}:{})},evidence:{processKey:body.processKey,cleared:body.clear===true},recordedAt:now});return {id:body.requestId};});return finishChange(body.requestId,result);
  }
  // The simple estimate workflow derives planning scope and reference quantity
  // from the permanent batch. A piece is the existing representation of Each.
  async function simpleEstimateContext(batch,tx,data){
    const plan=batch.processPlan,itemId=batch.itemId,quantity=Number(batch.quantity);
    if(!plan||batch.historical||batch.closed||batch.duplicate||batch.missingCalendar||!itemId||!positive(quantity)||quantity>1e12)throw fail('Choose an active standardized batch with a valid quantity.');
    const version=plan.profileVersionId?await findProfile(plan.profileVersionId,tx):null,config=await productConfiguration(itemId,tx,data);
    const unit=version?.config.batchBasis?.confirmed?version.config.batchBasis.unit:batch.basis||config.unit||'piece';
    const keys=applicable(plan).map(row=>row.key),scope=productionScope(unit,keys,version);
    const relevant=data.events.filter(row=>row.item_id===itemId&&row.scope===scope&&(!row.batch_id||row.batch_id===batch.id));
    const token=hash([batch.id,quantity,unit,plan.profileVersionId,keys,config.token,relevant.map(row=>row.id)]);
    return {plan,itemId,quantity,unit,version,config,keys,scope,token};
  }
  async function simpleEstimatePreview(id){
    const batch=await findBatch(id),data=await context(),model=await simpleEstimateContext(batch,undefined,data);
    return {quantity:model.quantity,unit:model.unit,token:model.token,processes:PROCESSES.filter(row=>model.keys.includes(row.key))};
  }
  async function saveSimpleEstimates(id,body){
    if(!uuid(body.requestId)||typeof body.token!=='string'||!Array.isArray(body.edits)||!body.edits.length||body.edits.length>6)throw fail('Enter estimated person-hours for one or more processes.');
    const requestHash=hash([id,body]),batch=await findBatch(id);
    const result=await withTransaction(async tx=>{
      const replay=await getSql('SELECT payload FROM production_adaptive_estimate_events WHERE id=?',[body.requestId],tx);
      if(replay){if(JSON.parse(replay.payload).requestHash!==requestHash)throw fail('Request ID already used.',409);return {id:body.requestId};}
      const data=await context(tx),model=await simpleEstimateContext(batch,tx,data);
      if(model.token!==body.token)throw fail('The batch or its estimates changed. Reopen the estimate entry and review.',409);
      const {itemId,quantity,unit,version,plan,keys,scope,config}=model,seen=new Set(),now=clock().toISOString(),batchId=body.batchOnly===true?id:'';
      const prior=resolve({version,plan,itemId,unit,quantity,batchId:batchId||undefined},data);
      for(const edit of body.edits){
        if(!edit||!keys.includes(edit.processKey)||seen.has(edit.processKey)||!positive(edit.hours)||edit.hours>100000)throw fail('Enter positive estimated person-hours for distinct applicable processes.');
        seen.add(edit.processKey);
        const previous=prior?.rates[edit.processKey],fixedSeconds=previous?.fixedSeconds||0,totalSeconds=edit.hours*3600;
        if(totalSeconds<fixedSeconds)throw fail('This estimate is below its fixed setup labor. Use Advanced to revise the fixed component.');
        const payload={referenceQuantity:quantity,fixedSeconds,secondsPerUnit:(totalSeconds-fixedSeconds)/quantity,source:'local_manual',manualRevision:Boolean(previous),actor:'administrator',requestHash};
        await runSql('INSERT INTO production_adaptive_estimate_events VALUES (?,?,?,?,?,?,?)',[seen.size===1?body.requestId:randomUUID(),itemId,edit.processKey,scope,batchId,now,JSON.stringify(payload)],tx);
      }
      // Establish missing planning configuration once. Keep already configured
      // standard quantities, units, profile versions and batch-only scope intact.
      if(!batchId&&(!config.unit||!positive(config.quantity))){
        await runSql('INSERT INTO production_adaptive_product_settings VALUES (?,?,?,?)',[randomUUID(),itemId,now,JSON.stringify({unit:config.unit||unit,quantity:positive(config.quantity)?config.quantity:quantity,applicableKeys:config.keys,requestHash})],tx);
      }
      await recordChange(tx,{id:body.requestId,itemId,batchId:batchId||null,kind:'manual_estimate',reason:batchId?'Batch-specific planning estimate':'Administrator planning estimate',before:data,reference:{unit,quantity,version,plan,...(batchId?{batchId}:{})},evidence:{processKeys:[...seen],simple:true},recordedAt:now});
      return {id:body.requestId};
    });return finishChange(body.requestId,result);
  }
  async function reviewBatch(id,requestedUnit,suppliedContext){
    const model=await detail(id),batch=model.batch;
    if(!batch.processPlan||batch.historical||batch.duplicate||batch.missingCalendar||!batch.itemId)throw fail('Choose an operational standardized batch.');
    const profile=model.measurementProfile,explicitUnit=requestedUnit?basis({unit:requestedUnit,confirmed:true}).unit:null;
    const knownUnit=profile?.config?.batchBasis?.confirmed?profile.config.batchBasis.unit:batch.basis||model.output?.basis||null;
    const unit=knownUnit||explicitUnit;
    const sessions=await sessionsFor(id),data=suppliedContext||await context();
    const outputRows=(model.output?.history||[]),superseded=new Set(outputRows.map(row=>row.supersedes_id).filter(Boolean));
    const output=outputRows.filter(row=>!superseded.has(row.id)&&!row.batch_task_id&&!row.phase&&row.kind==='accepted');
    const outputQuantity=output.length?sum(output,row=>row.quantity):null;
    let seconds=null,warning=null;
    try{if(!unit||explicitUnit&&knownUnit&&explicitUnit!==knownUnit)throw fail('Confirm a compatible production quantity unit first.');
      if(batch.processPlan.profileVersionId&&(!profile?.config.processConfirmed||!profile.requirements.filter(row=>row.disposition==='included').every(req=>req.reviewed&&applicable(batch.processPlan).some(process=>process.id===req.id&&process.key===req.processKey)))||batch.requirements.some(row=>row.processKey&&['cancelled','closed','not_applicable'].includes(row.status)))throw fail('Review the complete applicable standardized production scope first.');
      if(output.some(row=>row.basis!==unit)||new Set(output.map(row=>JSON.stringify([row.basis,row.quantity,row.effective_at?.slice(0,10)]))).size!==output.length)throw fail('Resolve incompatible or repeated batch output records first.');
      seconds=sessions.length?validateSessions(sessions,batch):0;if(model.actual?.open||model.actual?.pending||model.actual?.unlinked||model.evidenceWarning||model.progress?.schedule?.pending)throw fail('Resolve pending, unlinked or ambiguous labor or scheduling evidence.');
      const overlap=await getSql(`SELECT 1 FROM production_labor_effective_sessions s JOIN production_labor_sessions o ON s.employee_id=o.employee_id AND s.id<>o.id AND julianday(o.started_at)<julianday(s.finished_at) AND (o.finished_at IS NULL OR julianday(o.finished_at)>julianday(s.started_at)) WHERE s.batch_id=? LIMIT 1`,[id]);if(overlap)throw fail('Resolve overlapping employee timers first.');
      if(model.laborAllocation?.rows.some(row=>row.reviewedTotalMs!=null&&row.manualAdditionalMs==null))throw fail('Reconcile inclusive process hours with employee sessions before confirming the full record.');
      seconds+=sum(model.laborAllocation?.rows||[],row=>(row.manualAdditionalMs||0)/1000);
      if(!positive(seconds)||!sessions.length&&batch.requirements.filter(row=>row.processKey).some(row=>model.laborAllocation?.rows.find(entry=>entry.id===row.id)?.reviewedTotalMs==null))throw fail('Record finalized employee labor or reviewed actual hours for every applicable process before confirming the full record.');
    }catch(error){warning=error.message;seconds=null;}
    const processes=batch.requirements.filter(row=>row.processKey).map(row=>{const allocated=model.laborAllocation?.rows.find(a=>a.id===row.id);const measured=allocated&&!model.laborAllocation?.stale&&!model.laborAllocation?.unreliable?((allocated.directMs||0)+(allocated.allocatedMs||0)+(allocated.manualAdditionalMs||0))/1000:0;return {key:row.processKey,name:row.name,seconds:measured,completed:row.status==='completed'};});
    const current=data.full.get(id)||null;
    const attribution=await attributionFingerprint(id);
    return {batchId:id,itemId:batch.itemId,profileVersionId:batch.profileVersionId,unit,scope:productionScope(unit,processes.map(row=>row.key),profile),scheduledQuantity:Number(batch.quantity),outputQuantity,seconds,warning,processes,sessions:sessions.map(row=>({id:row.id,employeeId:row.employee_id,employeeName:row.employee_name,startedAt:row.started_at,finishedAt:row.finished_at,seconds:row.active_ms/1000,status:row.status})),sessionFingerprint:sessionFingerprint(sessions),attributionFingerprint:attribution,current,token:hash([batch.id,batch.profileVersionId,batch.quantity,unit,sessionFingerprint(sessions),attribution,processes,seconds,current?.id])};
  }
  async function confirm(id,body){
    if(!uuid(body.requestId))throw fail('Choose a request identity.');
    const prior=await getSql('SELECT payload FROM production_full_labor_events WHERE id=?',[body.requestId]);if(prior){if(JSON.parse(prior.payload).requestHash!==hash(body))throw fail('Request ID already used.',409);return {id:body.requestId};}
    const review=await reviewBatch(id,body.unit);
    if(review.token!==body.token)throw fail('Labor or batch evidence changed. Reload before confirming.',409);
    if(body.revoke!==true&&(body.confirmed!==true||!positive(Number(body.quantity))||Number(body.quantity)>1e12||!positive(review.seconds)||review.warning))throw fail(review.warning||'Confirm the full labor scope and actual production quantity.');
    if(body.revoke!==true&&review.outputQuantity!=null&&Number(body.quantity)!==review.outputQuantity)throw fail('The confirmed quantity conflicts with recorded batch output. Reconcile the output evidence before continuing.');
    const selected=body.revoke===true?[]:body.measuredProcesses||[];if(!Array.isArray(selected)||new Set(selected).size!==selected.length||selected.some(key=>!review.processes.some(row=>row.key===key&&positive(row.seconds))))throw fail('Select only verified attributed process labor.');
    const processSeconds=Object.fromEntries(review.processes.filter(row=>selected.includes(row.key)).map(row=>[row.key,row.seconds]));
    if(sum(Object.values(processSeconds),x=>x)>review.seconds+1e-6)throw fail('Selected task labor exceeds the verified batch total.');
    const remaining=body.revoke===true?{}:body.remaining||{};if(Object.keys(remaining).some(key=>!review.processes.some(row=>row.key===key&&(!row.completed||remaining[key]===0))||!nonnegative(remaining[key])||remaining[key]>100000))throw fail('Enter valid additional remaining person-hours for unfinished work.');
    const value={requestHash:hash(body),revoked:body.revoke===true,profileVersionId:review.profileVersionId,unit:review.unit,scope:review.scope,scheduledQuantity:review.scheduledQuantity,quantity:Number(body.quantity),seconds:review.seconds,sessionFingerprint:review.sessionFingerprint,attributionFingerprint:review.attributionFingerprint,processSeconds,remaining,actor:'administrator',sessions:review.sessions};
    const result=await withTransaction(async tx=>{const existing=await getSql('SELECT payload FROM production_full_labor_events WHERE id=?',[body.requestId],tx);if(existing){if(JSON.parse(existing.payload).requestHash!==value.requestHash)throw fail('Request ID already used.',409);return {id:body.requestId};}if(sessionFingerprint(await sessionsFor(id,tx))!==review.sessionFingerprint||await attributionFingerprint(id,tx)!==review.attributionFingerprint)throw fail('Labor changed before confirmation. Reload.',409);const last=await getSql('SELECT id FROM production_full_labor_events WHERE batch_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1',[id],tx);if((last?.id??null)!==(review.current?.id??null))throw fail('Full labor review changed. Reload.',409);const before=history?await context(tx):null,now=clock().toISOString();await runSql('INSERT INTO production_full_labor_events VALUES (?,?,?,?,?)',[body.requestId,id,review.itemId,now,JSON.stringify(value)],tx);await recordChange(tx,{id:body.requestId,itemId:review.itemId,kind:'overall_measurement',reason:body.revoke===true?'Full batch labor confirmation withdrawn':selected.length?'Verified batch labor with directly measured process evidence':'Verified full batch labor',before,reference:{},evidence:{batchId:id,reviewId:body.requestId,quantity:value.quantity,unit:value.unit,seconds:value.seconds,processSeconds,remaining,revoked:value.revoked},recordedAt:now});return {id:body.requestId};});return finishChange(body.requestId,result);
  }
  async function estimateHistory(query){
    if(!PROCESSES.some(row=>row.key===query.processKey))throw fail('Choose a standardized process.');
    const batch=query.batchId?await findBatch(query.batchId):null,version=query.versionId?await findProfile(query.versionId):null;
    const itemId=batch?.itemId??version?.item_id??Number(query.itemId);if(!Number.isSafeInteger(itemId)||itemId<1)throw fail('Choose a product.');
    const rows=await allSql('SELECT * FROM production_adaptive_estimate_events WHERE item_id=? AND process_key=? AND (batch_id=\'\' OR batch_id=?) ORDER BY recorded_at DESC,rowid DESC',[itemId,query.processKey,batch?.id||'']);
    return rows.map(row=>({id:row.id,recordedAt:row.recorded_at,batchOnly:Boolean(row.batch_id),scope:JSON.parse(row.scope),...JSON.parse(row.payload)}));
  }
  async function productConfiguration(itemId,tx,data){
    if(!Number.isSafeInteger(itemId)||itemId<1)throw fail('Choose a production product.');
    const product=await getSql('SELECT id,name FROM items WHERE id=?',[itemId],tx);
    if(!product)throw fail('Production product not found.',404);
    const today=new Intl.DateTimeFormat('en-CA',{timeZone:location==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock());
    const profile=await getSql(`SELECT id FROM production_profile_versions v WHERE item_id=? AND json_extract(config_json,'$.standardized')=1 AND
      ((status='published' AND effective_date<=? AND NOT EXISTS(SELECT 1 FROM production_profile_events e WHERE e.version_id=v.id AND e.action='archive')) OR status='draft')
      ORDER BY CASE WHEN status='published' THEN 0 ELSE 1 END,effective_date DESC,version DESC LIMIT 1`,[itemId,today],tx);
    const selected=profile?await findProfile(profile.id,tx):null;
    const version=selected?.config?.batchBasis?.confirmed&&selected.config.processConfirmed?selected:null;
    const events=data?data.events.filter(row=>row.item_id===itemId&&!row.batch_id):(await allSql('SELECT * FROM production_adaptive_estimate_events WHERE item_id=? AND batch_id=\'\' ORDER BY recorded_at,rowid',[itemId],tx)).map(row=>({...row,...JSON.parse(row.payload)}));
    const rawSetting=data?null:await getSql('SELECT * FROM production_adaptive_product_settings WHERE item_id=? ORDER BY recorded_at DESC,rowid DESC LIMIT 1',[itemId],tx);
    const setting=data?data.settings.get(itemId):rawSetting?{id:rawSetting.id,...JSON.parse(rawSetting.payload)}:null;
    const keys=version?version.requirements.filter(row=>row.disposition==='included').map(row=>row.processKey):setting?.applicableKeys||PROCESSES.map(row=>row.key);
    const plan={processes:PROCESSES.map(row=>({...row,applicable:keys.includes(row.key)}))};
    const matchingKeys=keys.slice().sort().join();
    const units=[...new Set([
      ...events.filter(row=>!row.cleared&&JSON.parse(row.scope)[1].join()===matchingKeys).map(row=>JSON.parse(row.scope)[0]),
      ...[...(data?.full?.values()||[])].filter(row=>row.itemId===itemId&&row.valid&&JSON.parse(row.scope)[1].join()===matchingKeys).map(row=>row.unit)
    ])];
    const confirmedUnit=version?.config.batchBasis.unit||null,unit=confirmedUnit||setting?.unit||(units.length===1?units[0]:null);
    const scope=unit?productionScope(unit,keys,version):null;
    const latest=events.filter(row=>row.scope===scope&&!row.cleared).at(-1);
    const quantity=(setting?.unit===unit?setting.quantity:null)||version?.config.batchQuantity||latest?.referenceQuantity||null;
    return {product,version,selected,keys,plan,unit,confirmedUnit,quantity,events,setting,token:hash([selected?.id,selected?.revision,setting?.id,events.map(row=>row.id)])};
  }

  async function productEstimateRows(config,data){
    const itemId=config.product.id;
    const {version,plan,unit,quantity}=config;
    const value=resolve({version,plan,itemId,unit,quantity:positive(quantity)?quantity:1},data);
    const fallback=version&&planningProfile&&positive(quantity)?await planningProfile(version,quantity):null;
    const allocationTotal=value&&positive(quantity)?sum(value.keys,key=>value.manual[key]?totalAt(value.manual[key],quantity):0):0;
    const rows=PROCESSES.map(process=>{
      const applicable= config.keys.includes(process.key),manual=value?.manual[process.key]||null,rate=value?.rates[process.key];
      let effective=rate?{fixedSeconds:rate.fixedSeconds,secondsPerUnit:rate.secondsPerUnit,source:rate.source,label:provenance(rate,value).label}:null;
      if(applicable&&!value?.cleared.includes(process.key)&&fallback){
        const req=fallback.requirements.find(row=>row.processKey===process.key),estimate=req?estimateRequirement(fallback.config,req,quantity):null;
        if(positive(estimate?.laborSeconds))effective={fixedSeconds:estimate.fixedLaborSeconds,secondsPerUnit:estimate.variableLaborSeconds/quantity,source:estimate.rateProvenance?.source||'local_manual',label:estimate.rateProvenance?.label||'Manual',provenance:estimate.rateProvenance||null};
      }
      return {...process,applicable,manual:manual?{fixedSeconds:manual.fixedSeconds,secondsPerUnit:manual.secondsPerUnit,referenceQuantity:manual.referenceQuantity}:null,effective,allocationProportion:manual&&allocationTotal>0?totalAt(manual,quantity)/allocationTotal:null};
    });
    return {value,rows};
  }
  async function productSummary(itemId,data){
    data??=await context();const config=await productConfiguration(itemId,undefined,data),{rows,value}=await productEstimateRows(config,data);
    return {product:config.product,profile:config.selected?{id:config.selected.id,status:config.selected.status}:null,quantity:config.quantity,unit:config.unit,unitLocked:Boolean(config.confirmedUnit),applicabilityLocked:Boolean(config.version),token:config.token,scope:value?.scope||null,rows};
  }
  async function estimateProduct(itemId,quantity,data){
    if(!positive(quantity)||quantity>1e12)throw fail('Enter a positive production quantity.');
    data??=await context();const config=await productConfiguration(itemId,undefined,data),{rows}=await productEstimateRows({...config,quantity},data);
    const estimates=rows.filter(row=>row.applicable).map(row=>({name:row.name,source:row.effective?.label||'Missing',seconds:row.effective?totalAt(row.effective,quantity):null}));
    const known=estimates.filter(row=>row.seconds!=null);
    return {quantity,unit:config.unit,rows:estimates,knownSeconds:known.length?sum(known,row=>row.seconds):null,complete:known.length===estimates.length&&estimates.length>0};
  }
  async function overallPerformance(query={}){
    if(query.phase||query.requirement)return []; // Overall evidence cannot be attributed to a process filter.
    const data=await context(),choices=new Map((await batchChoices()).map(batch=>[batch.id,batch])),groups=new Map();
    for(const record of data.full.values()){
      const batch=choices.get(record.batchId);if(!batch||!record.valid||!positive(record.quantity)||!positive(record.seconds)||Object.values(record.remaining||{}).some(hours=>hours>0))continue;
      if(query.from&&batch.date<query.from||query.to&&batch.date>query.to||query.product&&!String(batch.item_name||batch.label).toLowerCase().includes(String(query.product).toLowerCase())||query.batch&&!record.batchId.includes(query.batch))continue;
      if(query.brand&&batch.company!==query.brand)continue;
      if(query.version&&(!record.profileVersionId||String((await findProfile(record.profileVersionId).catch(()=>null))?.version)!==String(query.version)))continue;
      if(query.status==='completed'&&batch.status!=='Completed'||query.status==='active'&&batch.status==='Completed'||query.status==='administrative_or_unresolved_closure')continue;
      const key=JSON.stringify([record.itemId,record.scope]);if(!groups.has(key))groups.set(key,{itemId:record.itemId,scope:record.scope,unit:record.unit,records:[]});groups.get(key).records.push(record);
    }
    const output=[];
    for(const group of groups.values()){
      const model=await productSummary(group.itemId,data),quantity=sum(group.records,row=>row.quantity),actualSeconds=sum(group.records,row=>row.seconds),applicable=model.rows.filter(row=>row.applicable),compatible=model.scope===group.scope&&applicable.length&&applicable.every(row=>row.effective);
      const estimates=compatible?await Promise.all(group.records.map(record=>estimateProduct(group.itemId,record.quantity,data))):[];
      const estimatedSeconds=estimates.length&&estimates.every(row=>row.complete)?sum(estimates,row=>row.knownSeconds):null;
      output.push({itemId:group.itemId,product:model.product.name,unit:group.unit,batchCount:group.records.length,quantity,actualSeconds,estimatedSeconds});
    }
    return output.sort((a,b)=>a.product.localeCompare(b.product));
  }
  async function productDashboard(itemId){
    const data=await context(),config=await productConfiguration(itemId,undefined,data);
    const {product,version,selected,plan,unit,quantity,confirmedUnit,token}=config,{value,rows}=await productEstimateRows(config,data);
    const [choices,sessions,receipts]=await Promise.all([batchChoices(),allSql(`SELECT batch_id,employee_id,status,review_status,active_ms FROM production_labor_effective_sessions WHERE item_id=?`,[itemId]),receiptHistory()]);
    const linked=choices.filter(batch=>batch.item_id===itemId&&batch.processPlan&&!batch.legacyProductionHistory?.historical);
    const withManual=new Set(receipts.filter(row=>row.laborEntries?.some(entry=>entry.seconds!=null)).map(row=>row.batchId));
    const sessionsByBatch=new Map();for(const session of sessions){if(!sessionsByBatch.has(session.batch_id))sessionsByBatch.set(session.batch_id,[]);sessionsByBatch.get(session.batch_id).push(session);}
    const recorded=rows=>sum(rows.filter(row=>row.status==='finished'&&row.review_status!=='pending'&&positive(row.active_ms)),row=>row.active_ms/1000);
    const unlinked=sessionsByBatch.get(null)||[],candidates=[];
    for(const batch of linked){
      const records=sessionsByBatch.get(batch.id)||[],current=data.full.get(batch.id);
      if(!records.length&&!withManual.has(batch.id)&&!current&&!unlinked.length)continue;
      const entry={id:batch.id,date:batch.date,number:batch.number,company:batch.company,quantity:Number(batch.units),unit:unit||null,recordedSeconds:recorded(records),sessionCount:records.length,attributedSeconds:null,confirmed:Boolean(current?.valid),actualQuantity:current?.valid?current.quantity:null,warning:null};
      if(current?.valid){entry.unit=current.unit;entry.recordedSeconds=current.seconds;entry.attributedSeconds=sum(Object.values(current.processSeconds||{}),x=>x);entry.confirmedAt=current.recordedAt;entry.additionalWork=Object.values(current.remaining||{}).some(hours=>hours>0);}
      else if(records.length||withManual.has(batch.id)||current){
        try{const review=await reviewBatch(batch.id,unit,data);entry.unit=review.unit;entry.warning=review.warning;entry.actualQuantity=review.outputQuantity;entry.eligible=positive(review.seconds)&&!review.warning;entry.recordedSeconds=review.seconds??entry.recordedSeconds;entry.attributedSeconds=sum(review.processes,row=>row.seconds);}
        catch(error){entry.warning=error.status?error.message:'Labor evidence could not be retrieved.';}
      }else entry.warning='Product-only labor must be associated with the correct batch.';
      candidates.push(entry);
    }
    candidates.sort((a,b)=>Number(a.confirmed)-Number(b.confirmed)||b.date.localeCompare(a.date)||a.number-b.number);
    const waiting=candidates.filter(row=>!row.confirmed&&(row.recordedSeconds>0||row.sessionCount>0||data.full.has(row.id)));
    const initialManual={};for(const req of version?.requirements||[]){const rate=manualProfile(version,req);if(rate)initialManual[req.processKey]=rate;}
    const comparison=value?laborComparisons({keys:value.keys,quantity,initialManual,events:data.events.filter(event=>event.item_id===itemId&&!event.batch_id&&event.scope===value.scope),records:data.fullHistory.filter(record=>record.itemId===itemId&&record.scope===value.scope&&data.full.get(record.batchId)?.valid),currentRates:Object.fromEntries(rows.filter(row=>row.applicable&&row.effective).map(row=>[row.key,row.effective]))}):null;
    return {product,profile:selected?{id:selected.id,status:selected.status}:null,quantity,unit,unitLocked:Boolean(confirmedUnit),token,allocationToken:hash([token,value?.sample?.revisions||[]]),rows,issues:value?.issues||[],sample:value?.sample||null,comparison,
      recordedSeconds:sum(candidates,row=>row.recordedSeconds),unlinkedSeconds:recorded(unlinked),waitingCount:waiting.length,eligibleCount:waiting.filter(row=>row.eligible).length,batches:candidates};
  }

  async function saveProduct(itemId,body){
    if(!uuid(body.requestId)||!Array.isArray(body.edits)||body.edits.length>6||((body.edits.length||body.allocation||body.quantity!=null)&&(!positive(body.quantity)||body.quantity>1e12)))throw fail('Enter a valid standard batch quantity and labor estimates.');
    const unit=basis({unit:body.unit,confirmed:true}).unit;
    if(!unit)throw fail('Choose the measurement unit.');
    const requestHash=hash([itemId,body]);
    const result=await withTransaction(async tx=>{
      const replay=await getSql('SELECT payload FROM production_adaptive_product_settings WHERE id=?',[body.requestId],tx);
      if(replay){if(JSON.parse(replay.payload).requestHash!==requestHash)throw fail('Request ID already used.',409);return {id:body.requestId};}
      const data=body.allocation===true||history?await context(tx):null;
      const config=await productConfiguration(itemId,tx,data);
      if(body.token!==config.token)throw fail('Product estimates or configuration changed. Refresh and review your edits.',409);
      if(config.confirmedUnit&&config.confirmedUnit!==unit)throw fail('Use the confirmed product measurement unit.');
      const keys=body.applicableKeys??config.keys;
      if(!Array.isArray(keys)||!keys.length||new Set(keys).size!==keys.length||keys.some(key=>!PROCESSES.some(row=>row.key===key)))throw fail('Choose applicable standardized processes.');
      if(config.version&&JSON.stringify([...keys].sort())!==JSON.stringify([...config.keys].sort()))throw fail('Use Production Requirements to revise an existing standardized profile.');
      if(body.allocation&&JSON.stringify([...keys].sort())!==JSON.stringify([...config.keys].sort()))throw fail('Save applicability before redistributing labor.');
      const seen=new Set(),scope=productionScope(unit,keys,config.version),now=clock().toISOString();
      let allocation=null,prior=null;
      if(body.allocation===true){
        if(body.edits.length!==config.keys.length)throw fail('Include every applicable process in the revised allocation.');
        if(body.edits.some(edit=>!edit||!config.keys.includes(edit.processKey)||edit.clear!==true&&(!nonnegative(Number(edit.fixedHours))||!nonnegative(Number(edit.variableHours)))))throw fail('Enter valid process labor hours.');
        prior=resolve({version:config.version,plan:config.plan,itemId,unit,quantity:body.quantity},data);
        const displayed=resolve({version:config.version,plan:config.plan,itemId,unit:config.unit,quantity:positive(config.quantity)?config.quantity:1},data);
        if(body.allocationToken!==hash([config.token,displayed?.sample?.revisions||[]]))throw fail('Production labor evidence changed. Refresh and review the allocation.',409);
        const benchmark=prior?.sample?prior.sample.secondsPerUnit*body.quantity:null,total=sum(body.edits,edit=>edit.clear===true?0:(Number(edit.fixedHours)+Number(edit.variableHours))*3600);
        const mismatch=benchmark!=null&&(Math.abs(total-benchmark)>.05||body.edits.some(edit=>edit.clear===true));
        if(body.balancedRedistribution===true&&(benchmark==null||mismatch))throw fail('Balance every applicable process against the verified labor budget before saving.');
        if(mismatch&&body.confirmDifference!==true)throw fail('The revised allocation differs from verified labor. Confirm the separate planning estimate before saving.');
        for(const edit of body.edits){const rate=prior?.rates[edit.processKey];if(rate?.source==='local_completed_batch'&&(edit.clear===true||Math.abs(Number(edit.fixedHours)*3600-rate.fixedSeconds)>.05||Math.abs(Number(edit.variableHours)*3600-rate.secondsPerUnit*body.quantity)>.05))throw fail('Directly measured process labor is protected. Review its underlying measurement evidence before changing it.');}
        const previousRates=Object.fromEntries(config.keys.map(key=>{const rate=prior?.rates[key];return [key,rate?{fixedSeconds:rate.fixedSeconds,secondsPerUnit:rate.secondsPerUnit}:null];}));
        allocation={id:body.requestId,evidenceRevisions:prior?.sample?.revisions||[],sample:prior?.sample||null,benchmarkSeconds:benchmark,allocatedSeconds:total,confirmedDifference:body.confirmDifference===true,protectMeasured:true,quantity:body.quantity,unit,actor:'administrator',recordedAt:now,previousRates,previous:Object.fromEntries(config.keys.map(key=>[key,previousRates[key]?totalAt(previousRates[key],body.quantity):null]))};
      }
      for(const edit of body.edits){
        if(!edit||!keys.includes(edit.processKey)||seen.has(edit.processKey))throw fail('Choose distinct applicable processes.');seen.add(edit.processKey);
        const fixedSeconds=Number(edit.fixedHours)*3600,variableSeconds=Number(edit.variableHours)*3600;
        if(edit.clear!==true&&(!nonnegative(fixedSeconds)||!nonnegative(variableSeconds)||!positive(fixedSeconds+variableSeconds)||fixedSeconds+variableSeconds>360000000))throw fail('Enter positive manual hours or clear the estimate.');
        const payload={referenceQuantity:body.quantity,fixedSeconds:edit.clear===true?0:fixedSeconds,secondsPerUnit:edit.clear===true?0:variableSeconds/body.quantity,source:'local_manual',cleared:edit.clear===true,actor:'administrator',requestHash,...(allocation?{allocation,manualRevision:Boolean(prior?.rates[edit.processKey])}: {})};
        await runSql('INSERT INTO production_adaptive_estimate_events VALUES (?,?,?,?,?,?,?)',[randomUUID(),itemId,edit.processKey,scope,'',now,JSON.stringify(payload)],tx);
      }
      await runSql('INSERT INTO production_adaptive_product_settings VALUES (?,?,?,?)',[body.requestId,itemId,now,JSON.stringify({unit,quantity:body.quantity,applicableKeys:keys,requestHash,...(allocation?{allocation}: {})})],tx);
      await recordChange(tx,{id:body.requestId,itemId,kind:allocation?'manual_allocation':'manual_estimate',reason:allocation?'Administrator revised the process labor distribution':'Administrator planning estimate',before:data,reference:{unit,quantity:body.quantity},evidence:allocation,recordedAt:now});
      return {id:body.requestId};
    });return finishChange(body.requestId,result);
  }
  let observing=null,seeded=false;
  async function observeHistory(){
    if(!history)return;
    if(observing)return observing;
    observing=(async()=>{
      const ledger=history(),data=await context(),settings=await ledger.settings(),existing=await ledger.list(),ids=new Set(existing.map(row=>row.id));
      const products=new Set((await allSql('SELECT id FROM items')).map(row=>row.id)),items=new Set([...data.events.map(row=>row.item_id),...data.fullHistory.map(row=>row.itemId)].filter(id=>products.has(id)));
      if(!seeded&&!settings.bootstrap_done){
        for(const itemId of items){
          const timeline=[...data.events.filter(row=>row.item_id===itemId&&row.recorded_at<settings.bootstrap_at).map(event=>({event,time:event.recorded_at,group:event.requestHash||event.id})),...data.fullHistory.filter(row=>row.itemId===itemId&&row.recordedAt<settings.bootstrap_at).map(record=>({record,time:record.recordedAt,group:record.id}))].sort((a,b)=>a.time.localeCompare(b.time));
          const replay={events:[],full:new Map(),fullHistory:[],settings:data.settings};
          for(let index=0;index<timeline.length;){const action=timeline[index],group=[];do{group.push(timeline[index++]);}while(index<timeline.length&&timeline[index].group===action.group);
            const last=group.at(-1),revision=last.event?.allocation,record=last.record,event=last.event,scope=record?.scope||event?.scope,quantity=revision?.quantity||event?.referenceQuantity||record?.scheduledQuantity;
            const reference={unit:scope?JSON.parse(scope)[0]:undefined,quantity:positive(quantity)?quantity:undefined,...(event?.batch_id?{batchId:event.batch_id}:{})};
            const before=await historyState(itemId,replay,undefined,reference);
            for(const entry of group){if(entry.event)replay.events.push(entry.event);else{replay.full.set(entry.record.batchId,{...entry.record,valid:!entry.record.revoked});replay.fullHistory.push(entry.record);}}
            const after=await historyState(itemId,replay,undefined,reference);if(after.scope!==scope)continue;
            const id='prior-'+hash([itemId,action.group]);if(ids.has(id))continue;
            await ledger.record({id,itemId,product:after.product,batchId:event?.batch_id||null,kind:record?'overall_measurement':revision?'manual_allocation':'manual_estimate',reason:'Reconstructed from preserved Phase 2 evidence',before,after,recordedAt:action.time,historical:true,evidence:record?{batchId:record.batchId,reviewId:record.id,quantity:record.quantity,seconds:record.seconds,unit:record.unit,processSeconds:record.processSeconds,revoked:record.revoked}:revision||null});
          }
        }
        await ledger.markSeeded();seeded=true;
      }
      const latest=await ledger.list();
      for(const itemId of items){const previous=latest.find(row=>row.itemId===itemId&&!row.batchId);if(!previous)continue;
        const state=await historyState(itemId,data,undefined,{unit:previous.unit,quantity:previous.quantity});if(state.scope!==previous.scope)continue;
        const change=require('./production-labor-history').calculation(previous.after,state,'evidence_review',settings.threshold);if(!change.notify)continue;
        // Recheck against the latest committed ledger entry under the write lock.
        const stored=await ledger.stored(previous.id),oldContext=stored?.impactContext?require('./production-labor-history').replaceContext(data,itemId,stored.impactContext.after):null;
        await withTransaction(async tx=>{const current=await getSql('SELECT id FROM production_labor_calculations WHERE item_id=? AND json_extract(payload,\'$.batchId\') IS NULL ORDER BY recorded_at DESC,rowid DESC LIMIT 1',[itemId],tx);if(current?.id!==previous.id)return;
          const id='review-'+hash([previous.id,state.rows,state.issues,state.sample?.revisions]);
          await ledger.record({id,itemId,product:state.product,kind:'evidence_review',reason:'Production evidence or applicable planning rates changed',before:previous.after,after:state,previousContext:oldContext,updatedContext:data},tx);
        });
      }
    })().finally(()=>{observing=null;});return observing;
  }
  function register(app){const route=(method,path,fn)=>app[method]('/admin/adaptive-labor'+path,async(req,res)=>{if(!requireAdmin(req,res))return;res.set('Cache-Control','no-store');try{res.json(await fn(req));}catch(error){if(!error.status)console.error('Adaptive labor:',error.message);res.status(error.status||500).json({message:error.status?error.message:'Adaptive labor is temporarily unavailable.'});}});route('post','/estimate',req=>saveEstimate(req.body||{}));route('get','/overall-performance',req=>overallPerformance(req.query));route('get','/estimate-history',req=>estimateHistory(req.query));route('get','/products/:id',req=>productDashboard(Number(req.params.id)));route('post','/products/:id/estimates',req=>saveProduct(Number(req.params.id),req.body||{}));route('get','/batches/:id/simple-estimates',req=>simpleEstimatePreview(req.params.id));route('post','/batches/:id/simple-estimates',req=>saveSimpleEstimates(req.params.id,req.body||{}));route('get','/batches/:id',req=>reviewBatch(req.params.id,req.query.unit));route('post','/batches/:id/confirm',req=>confirm(req.params.id,req.body||{}));}
  return {initialize,context,resolve,resolveVersion,batchEstimates,saveEstimate,reviewBatch,confirm,register,observeHistory,productSummary,estimateProduct,saveProduct};
}
module.exports={create,reconcile,laborComparisons,scopeKey,totalAt,sessionFingerprint,validateSessions};
