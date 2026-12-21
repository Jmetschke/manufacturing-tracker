const {createHash}=require('node:crypto');
const {centralDay}=require('./production-labor');
const {quantities}=require('./production-forecast');
const {variable}=require('./production-requirement-config');
const {PROCESSES}=require('./standard-processes');
const {groupingSuggestions}=require('./production-grouped-tasks');
const {nonProductionBatchItemNames}=require('../public/production-calendar-config');
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const norm=value=>String(value||'').trim().toLowerCase().replace(/\s+/g,' ');
const key=(location,kind,id)=>kind+':'+hash([location,kind,id]);
const positive=value=>typeof value==='number'&&Number.isFinite(value)&&value>0;
const clean=value=>typeof value==='string'?value.trim().slice(0,200):'';
const ordered=value=>value==null?null:Array.isArray(value)?value.map(ordered):typeof value==='object'?
  Object.fromEntries(Object.keys(value).sort().map(k=>[k,ordered(value[k])])):value;
const fingerprint=value=>hash(ordered(value));
const basis=value=>({unit:value?.unit??null,confirmed:value?.confirmed===true});
// Conversion bindings contain local requirement and task IDs. Compare only
// confirmed calculation semantics, and validate the actual local conversion.
const conversion=value=>value?{method:value.method,factor:value.factor,rounding:value.rounding,confirmed:value.confirmed===true}:null;

function requirementContract(config,req) {
  const method=req.labor?.method;
  const mode=variable(method)?'per-unit':method==='fixed-occurrence'?'per-occurrence':'per-batch';
  const unit=mode==='per-unit'?req.timingBasis?.unit:mode==='per-occurrence'?'occurrence':req.outputBasis?.unit;
  const batchSize={quantity:config.batchQuantity??null,unit:config.batchBasis?.unit??null};
  let ready=Boolean(config.processConfirmed&&config.batchBasis?.confirmed&&positive(batchSize.quantity)&&
    req.reviewed&&req.disposition==='included'&&method&&unit&&req.outputBasis?.confirmed);
  if(ready) {
    try {
      const resolved=quantities(config,req,batchSize.quantity);
      ready=!resolved.quantityIssues.length&&!resolved.outputIssues.length&&
        (mode!=='per-unit'||positive(resolved.laborQuantity))&&positive(resolved.finishedOutputQuantity);
    }catch{ready=false;}
  }
  const standardProcess=req.processKey?{key:req.processKey,applicable:req.disposition==='included',measurement:'combined-person-hours'}:null;
  if(standardProcess&&(!config.standardized||!PROCESSES.some(row=>row.key===standardProcess.key&&row.phase===req.phase)||!standardProcess.applicable||req.taskId!=null||req.timingTaskId!=null))ready=false;
  const process={...(standardProcess?{processKey:req.processKey,dependencies:req.processDependencies,schedulingNote:req.schedulingNote}:{}),phase:req.phase,designation:req.designation,disposition:req.disposition,
    condition:norm(req.condition),alternative:norm(req.alternative),taskBasis:basis(req.taskBasis),
    timingBasis:basis(req.timingBasis),outputBasis:basis(req.outputBasis),scheduleConversion:conversion(req.scheduleConversion),
    timingConversion:conversion(req.timingConversion),handledConversion:conversion(req.handledConversion),
    outputConversion:conversion(req.outputConversion),handledPieceLabor:req.handledPieceLabor===true,
    outputSource:req.outputSource||null,labor:{method:method||null,setupSeconds:req.labor?.setupSeconds??null,waitingSeconds:req.labor?.waitingSeconds??null},
    materials:(req.packagingMaterials||[]).map(row=>({name:norm(row.name),basis:basis(row.basis),conversion:conversion(row.conversion)}))};
  return {ready,method:method||null,basis:mode,unit:unit||null,batchSize,
    phase:req.phase||null,processFingerprint:fingerprint([batchSize,process]),...(standardProcess?{standardProcess}:{})};
}

function descriptor(value) {
  return {...value,revision:fingerprint(value)};
}

async function buildCatalog({location,allSql,clock=()=>new Date(),tx}) {
  const [items,tasks,aliases,versions]=await Promise.all([
    allSql('SELECT id,name,production_company,common_name,distru_name,alternate_names FROM items ORDER BY id',[],tx),
    allSql('SELECT id,name FROM tasks ORDER BY id',[],tx),
    allSql('SELECT item_id,metrc_name FROM item_metrc_names ORDER BY item_id,metrc_name',[],tx),
    allSql(`SELECT id,item_id,config_json,requirements_json FROM production_profile_versions v WHERE status='published'
      AND effective_date<=? AND NOT EXISTS (SELECT 1 FROM production_profile_events e WHERE e.version_id=v.id AND e.action='archive')
      ORDER BY effective_date DESC,version DESC`,[centralDay(clock())],tx)
  ]);
  const latest=new Map();
  for(const row of versions)if(!latest.has(row.item_id))latest.set(row.item_id,row);
  const internal=new Map(),entries=[];
  function add(value,privateData){const row=descriptor(value);entries.push(row);internal.set(row.key,{...privateData,descriptor:row});return row;}
  const taskKeys=new Map(tasks.map(row=>[row.id,add({kind:'task',key:key(location,'task',row.id),name:clean(row.name),
    aliases:[],brand:null,productKey:null,taskKey:null,contract:null,requirements:[]},{localId:row.id}).key]));
  const excluded=new Set([...nonProductionBatchItemNames].map(norm));
  const grouped=groupingSuggestions(tasks);
  for(const item of items) {
    if(excluded.has(norm(item.name)))continue;
    const productKey=key(location,'product',item.id), version=latest.get(item.id);
    const config=version?JSON.parse(version.config_json):null;
    const allRequirements=version?JSON.parse(version.requirements_json):[];
    const requirements=allRequirements.filter(row=>row.disposition==='included');
    if(config?.standardized)requirements.sort((a,b)=>PROCESSES.findIndex(row=>row.key===a.processKey)-PROCESSES.findIndex(row=>row.key===b.processKey));
    const processModel=config?.standardized?{version:1,measurement:'combined-person-hours',applicability:PROCESSES.map(process=>({key:process.key,applicable:allRequirements.some(req=>req.processKey===process.key&&req.disposition==='included')}))}:null;
    const related=[];
    for(const req of requirements){
      const timingTaskId=req.timingTaskId??req.taskId;
      const contract=requirementContract(config,req);
      if(variable(req.labor?.method)&&!req.handledPieceLabor&&(grouped.has(req.taskId)||grouped.has(req.timingTaskId)))contract.ready=false;
      const row=add({kind:'requirement',key:key(location,'requirement',[item.id,req.id]),name:clean(req.name),
        aliases:[],brand:clean(item.production_company)||null,productKey,taskKey:taskKeys.get(timingTaskId)||null,
        contract,requirements:[]},
      {localId:req.id,itemId:item.id,profileId:version.id,requirement:req});
      related.push(row);
    }
    const batchSize=config?{quantity:config.batchQuantity??null,unit:config.batchBasis?.unit??null}:null;
    const ready=Boolean(config?.processConfirmed&&config.batchBasis?.confirmed&&positive(batchSize?.quantity)&&
      related.length&&related.every(row=>row.contract.ready)&&requirements.every(row=>row.designation==='required')&&(!processModel||allRequirements.length===PROCESSES.length&&new Set(allRequirements.map(row=>row.processKey)).size===PROCESSES.length&&PROCESSES.every(process=>allRequirements.some(row=>row.processKey===process.key))));
    const contract=config?{ready,method:'batch',basis:'per-batch',unit:batchSize.unit,batchSize,phase:null,
      processFingerprint:fingerprint([batchSize,related.map(row=>row.contract.processFingerprint),...(processModel?[processModel]:[])]),...(processModel?{processModel}:{})}:null;
    add({kind:'product',key:productKey,name:clean(item.name),aliases:[...new Set([
      item.common_name,item.distru_name,...String(item.alternate_names||'').split(/[\n;|]/),
      ...aliases.filter(row=>row.item_id===item.id).map(row=>row.metrc_name)].map(clean).filter(Boolean))].slice(0,40),
      brand:clean(item.production_company)||null,productKey:null,taskKey:null,contract,requirements:related.map(row=>row.key)},
    {localId:item.id,profileId:version?.id,config,requirements});
  }
  return {catalog:{location,entries},internal};
}

module.exports={buildCatalog,requirementContract,fingerprint,norm,key};
