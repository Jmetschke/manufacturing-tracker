const {SOURCE,rateState}=require('./production-rate-resolution');
const {key,fingerprint}=require('./production-rate-catalog');
const {retiredStandardRate}=require('./production-requirement-config');
const {quantities}=require('./production-forecast');

const remoteSources=new Set([SOURCE.remoteManual,SOURCE.remoteMeasured,SOURCE.acceptedRemote]);
function sourceLabel(rate){
  if(!rate||rateState(rate)!=='available')return 'No data available';
  if(rate.source===SOURCE.acceptedRemote)return 'Approved '+rate.origin+' replacement';
  if(remoteSources.has(rate.source))return 'Borrowed from '+rate.origin;
  if(rate.source===SOURCE.manual)return 'Local manual';
  if(rate.source===SOURCE.mapped)return 'Mapped Historical Estimate';
  if(rate.source===SOURCE.imported)return 'Imported reference';
  return 'Local measured';
}
function localProvenance(approval,location){
  if(!approval)return null;
  const source={manual:SOURCE.manual,mapped:SOURCE.mapped,exact:SOURCE.historical,family:SOURCE.historical,'task-wide':SOURCE.historical,imported:SOURCE.imported}[approval.source];
  if(!source||!Number.isFinite(approval.seconds)||approval.seconds<=0)return null;
  const rate={source,origin:location,value:approval.seconds,calculatedAt:approval.approvedAt??null,sample:approval.sample??null};
  return {...rate,label:sourceLabel(rate),...(source===SOURCE.mapped?{evidenceRevision:approval.evidenceRevision,components:approval.components}: {})};
}
function createPlanningRates({location,review,adaptive}){
  async function context(tx){
    if(!location)return null;
    const localAdaptive=adaptive?await adaptive.context(tx):null;
    try{return {...await review.view(tx),localAdaptive};}catch(error){
      // Normal local operations remain available even if the exchange cache cannot be read.
      console.error('Planning average information unavailable:',error.message);return {localAdaptive,entries:[]};
    }
  }
  function resolveVersion(version,data,quantity,batchId){
    if(!version)return version;
    const entries=new Map((data?.entries||[]).map(entry=>[entry.localKey,entry]));
    const resolved={...version,requirements:version.requirements.map(original=>{
      const req=retiredStandardRate(version.config,original.approval)?{...original,approval:null}:original;
      if(req.disposition!=='included')return req;
      const entry=entries.get(key(location,'requirement',[version.item_id,req.id]));
      const local=localProvenance(req.approval,location);
      // Historical or future profile versions retain their own approval policy.
      if(entry?.profileId!==version.id||!entry.effective||!(remoteSources.has(entry.effective.source)||entry.effective.source===SOURCE.completed&&!req.approval))return {...req,rateProvenance:local};
      const rate=entry.effective,identity=entry.identity;
      if(retiredStandardRate(version.config,rate)||retiredStandardRate(version.config,{source:rate.originSource}))return {...req,rateProvenance:local};
      if(identity.basis==='per-batch'&&quantity!=null&&identity.batchSize?.quantity!==quantity)return {...req,rateProvenance:local};
      const approval={source:rate.source,seconds:rate.value,
        mode:identity.basis==='per-unit'?'seconds-per-unit':req.labor.method,
        basis:identity.basis==='per-unit'?identity.unit:null,approvedAt:rate.approval?.approvedAt||rate.calculatedAt,
        sample:rate.sample??null};
      return {...req,approval,rateProvenance:{...rate,cacheRetrievedAt:rate.source===SOURCE.completed?null:rate.source===SOURCE.acceptedRemote?rate.cacheRetrievedAt??null:data.cache?.retrievedAt??null,cacheFresh:[SOURCE.acceptedRemote,SOURCE.completed].includes(rate.source)?null:data.cache?.fresh??false,
        label:sourceLabel(rate),localState:entry.localState,localApproval:req.approval??null}};
    })};
    return adaptive?adaptive.resolveVersion(resolved,data?.localAdaptive,quantity,batchId):resolved;
  }
  function reviewRevision(estimate){
    const remote=estimate.rows.filter(row=>remoteSources.has(row.rateProvenance?.source)||[SOURCE.completed,'local_reconciled'].includes(row.rateProvenance?.source)||row.rateProvenance?.evidenceRevision);
    return remote.length?fingerprint(remote.map(row=>[row.id,row.rateProvenance.source,row.rateProvenance.origin,row.rateProvenance.value,
      row.rateProvenance.identity,row.rateProvenance.evidenceRevision,row.rateProvenance.approval?.decisionId??null])):null;
  }
  // Legacy task-hours calculations multiply calendar units directly by seconds
  // per unit. Only offer mapped requirements whose verified labor quantity is
  // exactly the scheduled quantity, with no setup or conditional work.
  function legacyRates(version,data){
    const resolved=resolveVersion(version,data,version.config.batchQuantity),result=new Map();
    const counts=new Map();
    for(const req of resolved.requirements.filter(row=>row.disposition==='included')){const id=req.timingTaskId??req.taskId;counts.set(id,(counts.get(id)||0)+1);}
    for(const req of resolved.requirements){
      const timingId=req.timingTaskId??req.taskId,rate=req.rateProvenance;
      if(req.disposition!=='included'||req.designation!=='required'||!timingId||req.labor.method!=='quantity'||!req.reviewed||!version.config.processConfirmed)continue;
      if(counts.get(timingId)!==1)continue;
      const contract=version.config.batchBasis;
      if(!contract.confirmed||req.timingBasis?.unit!==contract.unit||!req.timingBasis.confirmed)continue;
      const exact=rule=>!rule||(rule.method==='unit'&&rule.factor===1&&rule.rounding==='exact'&&rule.confirmed===true);
      if(!exact(req.scheduleConversion)||!exact(req.timingConversion)||!exact(req.handledConversion))continue;
      const values=quantities(version.config,req,version.config.batchQuantity);
      if(values.quantityIssues.length||values.laborQuantity!==version.config.batchQuantity||!rate||req.approval?.mode!=='seconds-per-unit')continue;
      result.set(timingId,{...rate,label:sourceLabel(rate),basis:contract.unit});
    }
    return result;
  }
  return {context,resolveVersion,reviewRevision,legacyRates};
}
module.exports={createPlanningRates,sourceLabel,remoteSources};
