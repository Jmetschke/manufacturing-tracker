const {createHash,timingSafeEqual}=require('node:crypto');
const {locations}=require('./deployment-identity');
const {rateIdentity,eligibleOrigin,rateFromApproval,compatibleRates}=require('./production-rate-resolution');
const {batchMeasurementScope,standardizedMeasurementScope}=require('./production-average-measurements');
const {createRateMatching,confirmedRateMappings}=require('./production-rate-matching');
const {fingerprint}=require('./production-rate-catalog');
const {fail}=require('./production-requirement-config');
const {PROCESSES}=require('./standard-processes');

const MAX_RESPONSE=4*1024*1024;
const hex=value=>typeof value==='string'&&/^[a-f0-9]{64}$/.test(value);
const entityKey=(value,kind)=>typeof value==='string'&&value.startsWith(kind+':')&&hex(value.slice(kind.length+1));
const string=(value,max=200)=>typeof value==='string'&&value.length<=max;
const positive=value=>typeof value==='number'&&Number.isFinite(value)&&value>0;
const hashSecret=value=>createHash('sha256').update(value).digest();
const instant=value=>string(value,40)&&Number.isFinite(Date.parse(value))&&new Date(value).toISOString()===value;

function exchangeConfig(env,location) {
  const peer=location==='IL'?'NY':location==='NY'?'IL':null;
  if(env.PRODUCTION_RATE_EXCHANGE_ENABLED!=='true')return {enabled:false,peer};
  const inbound=env.PRODUCTION_RATE_INBOUND_TOKEN,outbound=env.PRODUCTION_RATE_OUTBOUND_TOKEN;
  try {
    const url=new URL(env.PRODUCTION_RATE_PEER_URL);
    const local=!env.RENDER&&env.NODE_ENV!=='production'&&url.protocol==='http:'&&url.hostname==='127.0.0.1'&&url.port;
    if(!peer||!string(inbound,256)||inbound.length<32||!string(outbound,256)||outbound.length<32||inbound===outbound||
      url.username||url.password||url.search||url.hash||url.pathname!=='/'||
      (!local&&(url.protocol!=='https:'||url.origin!==locations[peer].origin)))throw Error();
    return {enabled:true,peer,url:url.origin,inbound,outbound};
  }catch{return {enabled:false,peer,error:'Exchange configuration is incomplete or invalid.'};}
}

function authenticated(config,req) {
  if(!config.enabled||req.get('x-production-rate-location')!==config.peer)return false;
  const header=req.get('authorization')||'';
  if(!header.startsWith('Bearer ')||header.length>263)return false;
  return timingSafeEqual(hashSecret(header.slice(7)),hashSecret(config.inbound));
}

function checkedCatalog(payload,peer) {
  if(payload?.location!==peer||!Array.isArray(payload.entries)||payload.entries.length>5000)throw fail('Invalid peer catalog.',502);
  const entries=payload.entries.map(row=>{
    if(!row||!['product','task','requirement'].includes(row.kind)||!entityKey(row.key,row.kind)||
        !string(row.name)||!row.name.trim()||!Array.isArray(row.aliases)||row.aliases.length>40||row.aliases.some(v=>!string(v))||
        !(row.brand===null||string(row.brand))||!(row.productKey===null||entityKey(row.productKey,'product'))||
        !(row.taskKey===null||entityKey(row.taskKey,'task'))||!Array.isArray(row.requirements)||row.requirements.length>250||
        row.requirements.some(v=>!entityKey(v,'requirement')))throw fail('Invalid peer catalog entry.',502);
    let contract=null;
    if(row.contract!==null){
      const c=row.contract,size=c?.batchSize;
      if(!c||typeof c.ready!=='boolean'||!(c.method===null||string(c.method,40))||
          !['per-unit','per-batch','per-occurrence'].includes(c.basis)||!(c.unit===null||string(c.unit,60))||
          !(c.phase===null||string(c.phase,60))||!hex(c.processFingerprint)||
          !(size===null||(size&& (size.quantity===null||positive(size.quantity))&&(size.unit===null||string(size.unit,60))))||
          (c.ready&&(!c.method||!c.unit||!positive(size?.quantity)||!size.unit)))throw fail('Invalid peer process contract.',502);
      let standardProcess,processModel;
      if(c.standardProcess!=null){
        const p=c.standardProcess;
        if(row.kind!=='requirement'||!PROCESSES.some(process=>process.key===p.key&&process.phase===c.phase)||p.applicable!==true||p.measurement!=='combined-person-hours'||row.taskKey!==null)throw fail('Invalid standardized peer process.',502);
        standardProcess={key:p.key,applicable:true,measurement:p.measurement};
      }
      if(c.processModel!=null){
        const model=c.processModel;
        if(row.kind!=='product'||model.version!==1||model.measurement!=='combined-person-hours'||!Array.isArray(model.applicability)||model.applicability.length!==PROCESSES.length||
          model.applicability.some((entry,index)=>entry.key!==PROCESSES[index].key||typeof entry.applicable!=='boolean'))throw fail('Invalid standardized peer applicability.',502);
        processModel={version:1,measurement:model.measurement,applicability:model.applicability.map(entry=>({key:entry.key,applicable:entry.applicable}))};
      }
      contract={ready:c.ready,method:c.method,basis:c.basis,unit:c.unit,
        batchSize:size?{quantity:size.quantity,unit:size.unit}:null,phase:c.phase,processFingerprint:c.processFingerprint,...(standardProcess?{standardProcess}:{}),...(processModel?{processModel}:{})};
    }
    const clean={kind:row.kind,key:row.key,name:row.name,aliases:row.aliases,brand:row.brand,
      productKey:row.productKey,taskKey:row.taskKey,contract,requirements:row.requirements};
    if(fingerprint(clean)!==row.revision)throw fail('Peer catalog revision is invalid.',502);
    return {...clean,revision:row.revision};
  });
  const keys=new Map(entries.map(row=>[row.key,row]));
  if(keys.size!==entries.length||entries.some(row=>new Set(row.requirements).size!==row.requirements.length||
    (row.kind==='requirement'&&(keys.get(row.productKey)?.kind!=='product'||
      !keys.get(row.productKey)?.requirements.includes(row.key)||row.taskKey&&keys.get(row.taskKey)?.kind!=='task'))||
    (row.kind!=='product'&&row.requirements.length>0)||row.requirements.some(id=>keys.get(id)?.productKey!==row.key))) {
    throw fail('Ambiguous peer catalog relationships.',502);
  }
  for(const product of entries.filter(row=>row.contract?.processModel)){
    const expected=product.contract.processModel.applicability.filter(row=>row.applicable).map(row=>row.key);
    const actual=product.requirements.map(id=>keys.get(id)?.contract?.standardProcess?.key);
    if(expected.length!==actual.length||expected.some((value,index)=>value!==actual[index]))throw fail('Standardized peer applicability does not match requirements.',502);
  }
  if(entries.some(row=>row.contract?.standardProcess&&!keys.get(row.productKey)?.contract?.processModel))throw fail('Standardized requirement has no reviewed process model.',502);
  return {location:peer,entries};
}

function checkedRate(rate,origin) {
  // Rebuild the wire object explicitly. No original approval, log, employee,
  // session, output event, database ID, or free-text notes are transmitted.
  const identity=rateIdentity(rate?.identity);
  if(!identity||rate.origin!==origin||rate.originSource!=null||!instant(rate.calculatedAt)||!hex(rate.evidenceRevision))throw fail('Invalid aggregate rate.',502);
  const raw=rate.sample;
  const sample=raw?Object.fromEntries(['batchCount','quantity','personSeconds','first','last','sessionCount','reviewedTaskLogCount','outputRecordCount','directBatchCount','allocatedBatchCount','manualBatchCount']
    .filter(key=>raw[key]!=null).map(key=>[key,raw[key]])):null;
  if(sample&&Object.entries(sample).some(([key,value])=>['first','last'].includes(key)?
    !string(value,10)||!/^\d{4}-\d{2}-\d{2}$/.test(value):typeof value!=='number'||!Number.isFinite(value)||value<0))throw fail('Invalid aggregate sample.',502);
  if(sample&&['directBatchCount','allocatedBatchCount','manualBatchCount'].some(key=>sample[key]!=null&&(!Number.isSafeInteger(sample[key])||sample[key]>sample.batchCount)))throw fail('Invalid aggregate evidence counts.',502);
  const result={source:rate.source,origin,identity,value:rate.value,sample,calculatedAt:rate.calculatedAt,evidenceRevision:rate.evidenceRevision};
  if(!eligibleOrigin(result,origin,identity))throw fail('Aggregate has ineligible origin or evidence.',502);
  return result;
}

async function fetchPeer(config,kind,fetcher=fetch) {
  if(!config.enabled)throw fail('Peer exchange is disabled.',503);
  const response=await fetcher(config.url+'/internal/production-rates/v1/'+kind,{
    headers:{authorization:'Bearer '+config.outbound,'x-production-rate-location':config.peer==='IL'?'NY':'IL'},
    redirect:'error',signal:AbortSignal.timeout(30000)});
  if(!response.ok)throw fail('Peer exchange did not respond successfully.',503);
  if(Number(response.headers.get('content-length'))>MAX_RESPONSE)throw fail('Peer response exceeds the supported size.',502);
  let size=0;const chunks=[];
  for await(const chunk of response.body){size+=chunk.length;if(size>MAX_RESPONSE)throw fail('Peer response exceeds the supported size.',502);chunks.push(chunk);}
  try{return JSON.parse(Buffer.concat(chunks).toString('utf8'));}catch{throw fail('Peer response is invalid.',502);}
}

function createProductionRateExchange({location,env,allSql,getSql,runSql,withTransaction,outstanding,requireAdmin,
  clock=()=>new Date(),fetcher=fetch}) {
  const config=exchangeConfig(env,location);
  const matching=createRateMatching({location,allSql,getSql,runSql,withTransaction,clock});
  let running=false,exporting=false,review;
  async function context(tx) {
    const [local,remote,rows]=await Promise.all([matching.catalog(tx),matching.cache('catalog',tx),matching.current(tx)]);
    const knownMappings=remote?confirmedRateMappings(local.catalog,remote.payload,rows):[];
    const mappings=remote?.fresh?knownMappings:[];
    return {local,mappings,knownMappings,rows};
  }
  async function exportRates() {
    const {local,mappings}=await context();
    const rates=[];
    for(const mapping of mappings){
      const record=local.internal.get(mapping.localKey);
      if(mapping.kind==='requirement'){
        const approval=record.requirement.approval;
        const rate=rateFromApproval(approval,mapping.identity,location);
        if((!record.requirement.processKey||rate.source==='local_manual')&&instant(approval?.approvedAt)&&eligibleOrigin(rate,location,mapping.identity)&&!(await review?.activeReplacement(record))){
          const safe={...rate,calculatedAt:approval.approvedAt,
            evidenceRevision:fingerprint([record.profileId,record.localId,approval.source,approval.seconds,approval.approvedAt,rate.sample])};
          rates.push(checkedRate(safe,location));
        }
      }
      if(!mapping.measurementEligible||mapping.identity.basis==='per-occurrence'||!record.profileId)continue;
      const itemId=mapping.kind==='product'?record.localId:record.itemId;
      const standardized=await outstanding.standardizedBatches?.(itemId,record.profileId)||[];
      if(record.requirement?.processKey||record.config?.standardized){
        if(!standardized.length)continue;
        const scopes=new Set(standardized.map(batch=>standardizedMeasurementScope(batch.processPlan,record.descriptor.contract.batchSize.unit)));
        if(scopes.size===1){
          const result=await outstanding.completedAverages({location,identity:mapping.identity,localItemId:itemId,
            localScope:[...scopes][0],requirementId:mapping.kind==='requirement'?record.localId:null,batchIds:standardized.map(batch=>batch.id)});
          if(result.rate)rates.push(checkedRate(result.rate,location));
        }
        continue;
      }
      const snapshots=await allSql('SELECT batch_id,profile_version_id,snapshot_json FROM production_forecast_snapshots WHERE item_id=? AND profile_version_id=? ORDER BY batch_id,revision DESC',[itemId,record.profileId]);
      // A profile can contain different optional/conditional execution scopes.
      // Until those are individually matched, only an unambiguous scope is shared.
      const latest=new Map();
      for(const row of snapshots)if(!latest.has(row.batch_id))latest.set(row.batch_id,row);
      const product= mapping.kind==='product'?record:local.internal.get(record.descriptor.productKey);
      const requiredIds=new Set(product.requirements.map(req=>req.id));
      const scopes=new Set([...latest.values()].map(row=>{
        const snapshot={...row,...JSON.parse(row.snapshot_json)};
        const ids=(snapshot.estimate?.rows||[]).map(line=>line.id);
        return ids.length===requiredIds.size&&new Set(ids).size===ids.length&&ids.every(id=>requiredIds.has(id))?
          batchMeasurementScope(snapshot):null;
      }));
      if(scopes.size!==1||scopes.has(null))continue;
      const result=await outstanding.completedAverages({location,identity:mapping.identity,localItemId:itemId,
        localScope:[...scopes][0],requirementId:mapping.kind==='requirement'?record.localId:null,batchIds:[...latest.keys()]});
      if(result.rate)rates.push(checkedRate(result.rate,location));
    }
    return {location,rates};
  }
  async function refresh(kind) {
    if(!['catalog','rates','both'].includes(kind))throw fail('Choose catalog or aggregate refresh.');
    if(running)throw fail('An exchange refresh is already running.',409);
    running=true;
    try{
      if(kind==='catalog'||kind==='both'){
        const payload=checkedCatalog(await fetchPeer(config,'catalog',fetcher),config.peer);
        await matching.storeCache('catalog',payload);
      }
      if(kind==='rates'||kind==='both'){
        const {mappings}=await context(),payload=await fetchPeer(config,'rates',fetcher);
        if(payload?.location!==config.peer||!Array.isArray(payload.rates)||payload.rates.length>10000)throw fail('Invalid peer aggregates.',502);
        const rates=payload.rates.map(rate=>checkedRate(rate,config.peer)).filter(rate=>
          mappings.some(mapping=>compatibleRates(rate.identity,mapping.identity)));
        const seen=new Set();
        for(const rate of rates){const key=fingerprint([rate.identity,rate.source]);if(seen.has(key))throw fail('Ambiguous peer aggregate rates.',502);seen.add(key);}
        await matching.storeCache('rates',{location:config.peer,rates});
      }
      return {ok:true};
    }catch(error){
      if(error.status)throw error;
      throw fail('Peer exchange is unavailable. Previously cached data is retained.',503);
    }finally{running=false;}
  }
  async function response(req,res,kind) {
    res.set('Cache-Control','no-store');
    if(!config.enabled)return res.status(404).json({message:'Rate exchange is disabled.'});
    if(!authenticated(config,req))return res.status(401).json({message:'Peer authentication required.'});
    if(kind==='rates'&&exporting)return res.status(503).json({message:'An aggregate export is already running.'});
    if(kind==='rates')exporting=true;
    try{
      const data=kind==='catalog'?(await matching.catalog()).catalog:await exportRates();
      if(Buffer.byteLength(JSON.stringify(data))>MAX_RESPONSE)throw fail('Aggregate response is too large.',503);
      res.json(data);
    }catch{res.status(503).json({message:'Aggregate exchange is temporarily unavailable.'});}
    finally{if(kind==='rates')exporting=false;}
  }
  async function reviewContext(tx){
    const [{local,mappings,knownMappings,rows},cached]=await Promise.all([context(tx),matching.cache('rates',tx)]);
    const rates=config.enabled&&cached?.fresh?cached.payload.rates.filter(rate=>eligibleOrigin(rate,config.peer,rate.identity)&&
      mappings.some(mapping=>compatibleRates(rate.identity,mapping.identity)&&(rate.source!=='local_completed_batch'||mapping.measurementEligible))):[];
    return {local,mappings:config.enabled?mappings:[],knownMappings,rows,rates,enabled:config.enabled,
      cache:cached?{retrievedAt:cached.retrieved_at,fresh:cached.fresh}:null};
  }
  async function eligibleCachedRates(){return (await reviewContext()).rates;}
  function attachReview(service){review=service;}
  function register(app){
    const root='/admin/production-rate-matches';
    const route=(method,path,handler)=>app[method](root+path,async(req,res)=>{
      if(!requireAdmin(req,res))return;
      res.set('Cache-Control','no-store');
      try{res.json(await handler(req));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Matching data is temporarily unavailable.'});}
    });
    route('get','',async()=>({...await matching.view(),exchange:{enabled:config.enabled,error:config.error||null},
      eligibleCachedRates:(await eligibleCachedRates()).length}));
    route('post','/review',req=>matching.review(req.body||{}));
    route('post','/refresh',req=>refresh(req.body?.kind));
    route('get','/history/:id',req=>matching.history(req.params.id));
  }
  return {initialize:matching.initialize,register,response,refresh,exportRates,eligibleCachedRates,reviewContext,attachReview,matching};
}

module.exports={createProductionRateExchange,exchangeConfig,authenticated,checkedCatalog,checkedRate,fetchPeer};
