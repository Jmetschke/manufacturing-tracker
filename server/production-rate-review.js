const {randomUUID}=require('node:crypto');
const {uuid}=require('./production-identity');
const {fail,text,retiredStandardRate}=require('./production-requirement-config');
const {fingerprint}=require('./production-rate-catalog');
const {SOURCE,rateFromApproval,resolveRate,compatibleRates,rateState}=require('./production-rate-resolution');

// Decisions overlay the current approved local requirement; published profiles and
// historical forecasts are immutable. A changed local approval or process requires
// a new review. An accepted value survives expired caches and mapping retirement.
const baseline=record=>{
  // The new wire metadata describes the same permanent standardized process.
  // Existing accepted values remain bound to their original reviewed scope.
  const {standardProcess,...contract}=record.descriptor.contract||{};
  return fingerprint([record.descriptor.contract?contract:null,record.requirement.approval??null]);
};
const rateKey=rate=>fingerprint([rate.identity,rate.origin,rate.source,rate.value,rate.evidenceRevision,rate.sample]);
const chooseRemote=(rates,identity,measurementEligible)=>rates.filter(rate=>compatibleRates(rate.identity,identity)&&
  (rate.source!==SOURCE.completed||measurementEligible)).sort((a,b)=>
  [SOURCE.completed,SOURCE.historical,SOURCE.manual].indexOf(a.source)-[SOURCE.completed,SOURCE.historical,SOURCE.manual].indexOf(b.source))[0]||null;

function createRateReview({location,allSql,getSql,runSql,withTransaction,exchange,requireAdmin,localMeasured,clock=()=>new Date()}){
  async function initialize(){
    await runSql(`CREATE TABLE IF NOT EXISTS production_rate_review_events(
      id TEXT PRIMARY KEY, location TEXT NOT NULL, local_key TEXT NOT NULL, baseline TEXT NOT NULL,
      proposal_key TEXT NOT NULL, action TEXT NOT NULL CHECK(action IN ('accept','retain','defer','restore')),
      actor TEXT NOT NULL, recorded_at TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
      evidence_json TEXT NOT NULL)`);
    await runSql('CREATE INDEX IF NOT EXISTS production_rate_review_local ON production_rate_review_events(location,local_key)');
    for(const operation of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_rate_review_no_${operation.toLowerCase()}
      BEFORE ${operation} ON production_rate_review_events BEGIN SELECT RAISE(ABORT,'Average decision history is retained'); END`);
  }
  const history=async(tx)=> (await allSql('SELECT * FROM production_rate_review_events WHERE location=? ORDER BY rowid',[location],tx)).map(row=>{
    const {request_hash,evidence_json,...rest}=row;return {...rest,evidence:JSON.parse(evidence_json)};
  });
  function activeDecision(record,events){
    const row=events.filter(event=>event.local_key===record.descriptor.key&&event.baseline===baseline(record)&&
      ['accept','restore'].includes(event.action)).at(-1);
    return row?.action==='accept'?row:null;
  }
  async function activeReplacement(record,tx){return activeDecision(record,await history(tx));}
  async function view(tx){
    const [context,events]=await Promise.all([exchange.reviewContext(tx),history(tx)]);
    const {local,mappings,knownMappings,rates,cache,enabled,rows}=context;
    const entries=[],measurementCache={};
    for(const record of local.internal.values()){
      if(!record.requirement)continue;
      const localKey=record.descriptor.key,version=baseline(record),pin=activeDecision(record,events);
      const mapping=mappings.find(row=>row.localKey===localKey);
      const contract=record.descriptor.contract;
      const localIdentity=record.requirement.processKey&&contract?.ready&&contract.basis!=='per-occurrence'?{
        productKey:record.descriptor.productKey,taskKey:record.descriptor.key,processScope:contract.processFingerprint,
        basis:contract.basis,unit:contract.unit,batchSize:contract.batchSize}:null;
      const identity=pin?.evidence.effective.identity||mapping?.identity||knownMappings.find(row=>row.localKey===localKey)?.identity||localIdentity;
      if(!identity)continue;
      const standardConfig={standardized:Boolean(record.requirement.processKey)};
      const activeApproval=retiredStandardRate(standardConfig,record.requirement.approval)?null:record.requirement.approval;
      const original=rateFromApproval(activeApproval,identity,location);
      // A changed shared identity cannot silently repurpose a pinned value.
      const pinned=pin;
      const measured=!pinned&&!activeApproval&&localMeasured?await localMeasured(record,identity,location,measurementCache):null;
      const current=pinned?pinned.evidence.effective:measured||original;
      const compatibleMapping=mapping&&compatibleRates(mapping.identity,identity);
      const remote=compatibleMapping?chooseRemote(rates.filter(rate=>!retiredStandardRate(standardConfig,rate)),identity,mapping.measurementEligible):null;
      const result=resolveRate({location,identity,local:current,remote,confirmedMatch:Boolean(enabled&&compatibleMapping)});
      const mappingEvidence=mapping?rows.filter(row=>row.status==='confirmed').map(row=>({id:row.match_id,revision:row.revision,localRevision:row.local_revision,remoteRevision:row.remote_revision})):[];
      const mappingRevision=mapping?fingerprint(mappingEvidence):null;
      let proposal=null;
      if(result.proposal){
        const key=fingerprint([location,localKey,version,rateKey(result.proposal.proposed)]);
        const previous=events.filter(row=>row.proposal_key===key).at(-1);
        if(!['retain','accept','restore'].includes(previous?.action)){
          proposal={key,token:fingerprint([key,mappingRevision,record.profileId,current,previous?.id??null]),current,proposed:result.proposal.proposed,
            mappingRevision,mappingEvidence,deferred:previous?.action==='defer'};
        }
      }
      entries.push({localKey,baseline:version,profileId:record.profileId,product:local.internal.get(record.descriptor.productKey)?.descriptor.name,
        requirement:record.descriptor.name,task:local.internal.get(record.descriptor.taskKey)?.descriptor.name??null,
        identity,original,effective:result.rate,state:result.state,localState:result.localState,proposal,
        accepted:pinned?.id??null,restoreToken:pinned?fingerprint([pinned.id,version]):null});
    }
    return {location,enabled,cache,entries,pending:entries.filter(row=>row.proposal).length,history:events};
  }
  let decisionQueue=Promise.resolve();
  function decide(body,actor){
    const result=decisionQueue.then(()=>decideOnce(body,actor));
    decisionQueue=result.catch(()=>{});
    return result;
  }
  async function decideOnce(body,actor){
    if(!uuid(body.requestId)||!['accept','retain','defer','restore'].includes(body.action)||typeof body.localKey!=='string'||typeof body.token!=='string')throw fail('Choose an individual average decision.');
    const reviewer=text(body.reviewer,120);
    if(!reviewer)throw fail('Enter the reviewing administrator name.');
    const requestHash=fingerprint(body);
    return withTransaction(async tx=>{
      const prior=await getSql('SELECT id,request_hash FROM production_rate_review_events WHERE request_id=? AND location=?',[body.requestId,location],tx);
      if(prior){if(prior.request_hash!==requestHash)throw fail('Request already used for another decision.',409);return {id:prior.id};}
      const data=await view(tx),entry=data.entries.find(row=>row.localKey===body.localKey),proposal=entry?.proposal;
      const restoring=body.action==='restore';
      if(!entry||(restoring?entry.restoreToken!==body.token:proposal?.token!==body.token))throw fail('This average or matching evidence changed. Refresh and review again.',409);
      const id=randomUUID(),now=clock().toISOString();
      const effective=body.action==='accept'?{...proposal.proposed,source:SOURCE.acceptedRemote,originSource:SOURCE.completed,cacheRetrievedAt:data.cache?.retrievedAt??null,
        approval:{decisionId:id,approvedAt:now,evidenceRevision:proposal.proposed.evidenceRevision}}:restoring?entry.original:entry.effective;
      const evidence={identity:entry.identity,profileId:entry.profileId,product:entry.product,requirement:entry.requirement,task:entry.task,original:entry.original,
        current:entry.effective,proposed:proposal?.proposed??null,mappingRevision:proposal?.mappingRevision??null,mappingEvidence:proposal?.mappingEvidence??[],effective,
        restoredDecision:restoring?entry.accepted:null};
      const restored=restoring?data.history.find(row=>row.id===entry.accepted):null;
      if(restoring){evidence.proposed=restored.evidence.proposed;evidence.mappingRevision=restored.evidence.mappingRevision;evidence.mappingEvidence=restored.evidence.mappingEvidence;}
      await runSql('INSERT INTO production_rate_review_events VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [id,location,entry.localKey,entry.baseline,restoring?restored.proposal_key:proposal.key,body.action,actor+' · declared reviewer: '+reviewer,now,body.requestId,requestHash,JSON.stringify(evidence)],tx);
      return {id};
    });
  }
  // Phase 4 callers may supply their existing local measurement policy. This
  // method performs no writes and never promotes a borrowed value into history.
  async function resolve({identity,local,localKey}){
    const context=await exchange.reviewContext();
    const mapping=context.mappings.find(row=>row.localKey===localKey&&compatibleRates(row.identity,identity));
    const record=context.local.internal.get(localKey);
    let effective=local;
    if(record?.requirement&&[SOURCE.manual,SOURCE.mapped].includes(local?.source)&&local.origin===location&&rateState(local)==='available'&&compatibleRates(local.identity,identity)){
      const pin=await activeReplacement(record);
      const original=rateFromApproval(record.requirement.approval,identity,location);
      if(pin&&compatibleRates(pin.evidence.effective.identity,identity)&&original.source===local.source&&rateState(original)==='available'&&local.value===original.value)effective=pin.evidence.effective;
    }
    const standardConfig={standardized:Boolean(record?.requirement?.processKey)};
    if(retiredStandardRate(standardConfig,effective))effective=null;
    return resolveRate({location,identity,local:effective,remote:mapping?chooseRemote(context.rates.filter(rate=>!retiredStandardRate(standardConfig,rate)),identity,mapping.measurementEligible):null,
      confirmedMatch:Boolean(mapping)});
  }
  function register(app){
    const route=(method,path,handler)=>app[method]('/admin/production-rate-review'+path,async(req,res)=>{
      if(!requireAdmin(req,res))return;
      res.set('Cache-Control','no-store');
      try{res.json(await handler(req));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Average review is temporarily unavailable.'});}
    });
    route('get','',()=>view());
    // Existing admin authentication is a shared access-code role; no individual
    // administrator account is available; preserve the declared reviewer alongside
    // the authenticated role in every event.
    route('post','/decision',req=>decide(req.body||{},'admin'));
  }
  return {initialize,view,decide,register,activeReplacement,resolve};
}
module.exports={createRateReview,chooseRemote};
