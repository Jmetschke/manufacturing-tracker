const { test } = require('node:test');
const assert = require('node:assert/strict');
const { randomUUID } = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { calculateManufacturingProgress } = require('../server/manufacturing-progress');
const { SOURCE,rateIdentity,compatibleRates,rateState,rateFromApproval,eligibleOrigin,resolveRate } = require('../server/production-rate-resolution');
const { batchMeasurementScope,completedBatchSample,aggregateCompletedBatches,createCompletedBatchAverages } = require('../server/production-average-measurements');

const itemId=17, timingTaskId=23, requirementId=randomUUID(), profileId=randomUUID();
const date='2026-12-18', completedAt=date+'T18:00:00.000Z';
const identity={productKey:'shared-product',taskKey:null,processScope:'reviewed-process-v1',basis:'per-unit',unit:'piece',batchSize:null};
const taskIdentity={...identity,taskKey:'shared-counting'};
const fixedIdentity={...identity,basis:'per-batch',batchSize:{quantity:100,unit:'piece'}};

function fixture({quantity=100,seconds=1000,site='IL',task=false,person=1}={}) {
  const batchId=randomUUID(), taskId=randomUUID(), snapshotId=randomUUID();
  const session={id:randomUUID(),employee_id:person,item_id:itemId,batch_id:batchId,
    started_at:date+'T15:00:00.000Z',finished_at:new Date(Date.parse(date+'T15:00:00Z')+seconds*1000).toISOString(),
    active_ms:seconds*1000,status:'finished',review_status:'none',revision:1};
  const link={taskId,basis:'piece',factor:1};
  const requirement={id:requirementId,status:'completed',completion:{status:'completed',completedAt},review:{outputLink:link}};
  const batch={id:batchId,itemId,cookDate:date,requirements:[requirement],generatedTaskIds:[taskId]};
  const line={id:requirementId,taskId:timingTaskId,phase:'Packaging',name:'Counting',laborBasis:'piece',laborQuantity:100,
    approvedRate:{mode:'seconds-per-unit',seconds:8},finishedOutputBasis:'piece',laborSeconds:800,
    variableLaborSeconds:800,fixedLaborSeconds:0,appliedConversions:{}};
  const snapshot={id:snapshotId,revision:1,profile_version_id:profileId,reviewNeeded:false,estimate:{
    scheduledBasis:'piece',scheduledQuantity:100,rows:[line],pending:[],totalLaborSeconds:800}};
  const outputRow=(batch_task_id,kind,amount)=>({id:randomUUID(),batch_id:batchId,item_id:itemId,batch_task_id,
    phase:null,basis:'piece',kind,quantity:amount,revision:1,effective_at:completedAt,recorded_at:completedAt});
  const output={available:true,planned:100,basis:'piece',groups:[],
    history:[outputRow(null,'plan',100),outputRow(null,'accepted',quantity),outputRow(taskId,'accepted',100)]};
  const actual={finalized:seconds*1000,open:0,pending:0,unlinked:0};
  const refresh=()=>calculateManufacturingProgress({batch,snapshots:[snapshot],actual,output,
    reviewedQuantities:{[requirementId]:{confirmed:true,basis:'piece',completed:100,source:'linked_output'}}});
  const reviewedAttributions=[{logId:1,reviewId:randomUUID(),reviewed:true,taskId:timingTaskId,allocations:[{
    id:session.id,batch_id:batchId,batch_task_id:taskId,status:'finished',review_status:'none',revision:1,
    intervals:[[session.started_at,session.finished_at]],active_ms:session.active_ms}]}];
  const detail={batch,progress:refresh(),history:[snapshot],actual,output};
  return {location:site,identity:task?taskIdentity:identity,localItemId:itemId,
    localScope:batchMeasurementScope(snapshot),requirementId:task?requirementId:null,detail,sessions:[session],reviewedAttributions};
}

const measure = options => completedBatchSample(fixture(options));
const remoteRate = () => aggregateCompletedBatches([measure({site:'NY'})],completedAt);
const localManual = {source:SOURCE.manual,origin:'IL',identity,value:15};

test('verified batches use accepted batch output once and quantity-weighted person-seconds',()=>{
  const a=measure({quantity:80,seconds:960}), b=measure({quantity:120,seconds:600});
  assert.equal(a.eligible,true);
  assert.equal(b.eligible,true);
  assert.equal(a.quantity,80); // detailed task output is not added to finished batch output
  const rate=aggregateCompletedBatches([a,b],completedAt);
  assert.equal(rate.value,1560/200);
  assert.deepEqual(rate.sample,{batchCount:2,quantity:200,personSeconds:1560,sessionCount:2,
    reviewedTaskLogCount:0,outputRecordCount:2,first:date,last:date});
  assert.equal(rate.source,SOURCE.completed);
  assert.equal(rate.origin,'IL');
  assert.equal(aggregateCompletedBatches([a],completedAt).sample.batchCount,1);
  assert.equal(aggregateCompletedBatches([b,a],date+'T19:00:00Z').evidenceRevision,rate.evidenceRevision);
  assert.throws(()=>aggregateCompletedBatches([a,a]),/unique/);
  assert.throws(()=>aggregateCompletedBatches([a,{...b,localScope:'another'}]),/compatible/);
  const fixed=[fixture({quantity:80,seconds:960}),fixture({quantity:120,seconds:600})].map(input=>
    completedBatchSample({...input,identity:fixedIdentity}));
  const fixedRate=aggregateCompletedBatches(fixed,completedAt);
  assert.equal(fixedRate.value,1560/2);
  assert.equal(fixedRate.sample.quantity,200);
});

test('incomplete, ambiguous, invalid and incompatible batches are excluded',()=>{
  const cases=[
    [input=>{input.detail.progress.finalizedComplete=false;},'unconfirmed_or_unreliable_batch'],
    [input=>{input.detail.progress.classification='active';},'unconfirmed_or_unreliable_batch'],
    [input=>{input.detail.batch.duplicate=true;},'unconfirmed_or_unreliable_batch'],
    [input=>{input.detail.history[0].reviewNeeded=true;},'unresolved_forecast_scope'],
    [input=>{input.localScope='changed';},'incompatible_local_process_scope'],
    [input=>{input.detail.actual.pending=1;},'unreliable_labor'],
    [input=>{input.detail.actual.unlinked=1;},'unreliable_labor'],
    [input=>{input.hasCompetingLabor=true;},'unreliable_labor'],
    [input=>{input.sessions[0].active_ms=0;},'invalid_or_overlapping_labor'],
    [input=>{input.detail.output.history[1].quantity=0;},'invalid_or_missing_batch_output'],
    [input=>{input.detail.output.history[1].basis='bag';},'invalid_or_missing_batch_output'],
    [input=>{input.detail.output.history.push({...input.detail.output.history[1],id:randomUUID()});},'invalid_or_missing_batch_output'],
    [input=>{input.detail.output.basis=null;},'unconfirmed_output_basis'],
    [input=>{input.identity={...fixedIdentity,batchSize:{quantity:200,unit:'piece'}};},'incompatible_batch_size']
  ];
  for(const [mutate,reason] of cases){
    const input=fixture();mutate(input);
    assert.deepEqual(completedBatchSample(input),{eligible:false,reason});
  }
  assert.equal(aggregateCompletedBatches([completedBatchSample({...fixture(),hasCompetingLabor:true})]),null);
});

test('only complete reviewed task attribution qualifies and session labor is never added twice',()=>{
  const input=fixture({task:true,seconds:900});
  assert.equal(completedBatchSample(input).personSeconds,900);
  assert.equal(completedBatchSample(input).quantity,100);
  const unreviewed=structuredClone(input);unreviewed.reviewedAttributions[0].reviewed=false;
  assert.equal(completedBatchSample(unreviewed).reason,'incomplete_or_overlapping_task_attribution');
  const duplicate=structuredClone(input);
  duplicate.reviewedAttributions.push({...duplicate.reviewedAttributions[0],logId:2});
  assert.equal(completedBatchSample(duplicate).reason,'incomplete_or_overlapping_task_attribution');
  const partial=structuredClone(input), allocation=partial.reviewedAttributions[0].allocations[0];
  allocation.active_ms/=2;allocation.intervals[0][1]=new Date(Date.parse(allocation.intervals[0][0])+allocation.active_ms).toISOString();
  assert.equal(completedBatchSample(partial).reason,'incomplete_or_overlapping_task_attribution');
  const stale=structuredClone(input);stale.reviewedAttributions[0].allocations[0].revision=2;
  assert.equal(completedBatchSample(stale).reason,'incomplete_or_overlapping_task_attribution');
  const parallel=fixture({seconds:900});
  parallel.sessions.push({...parallel.sessions[0],id:randomUUID(),employee_id:2});
  parallel.detail.actual.finalized*=2;
  assert.equal(completedBatchSample(parallel).personSeconds,1800);
  parallel.sessions[1].employee_id=1;
  assert.equal(completedBatchSample(parallel).reason,'invalid_or_overlapping_labor');
});

test('local rate provenance and explicit states preserve existing approval policy',()=>{
  assert.equal(rateFromApproval({source:'manual',mode:'seconds-per-unit',basis:'piece',seconds:12},identity,'IL').source,SOURCE.manual);
  assert.equal(rateFromApproval({source:'exact',mode:'seconds-per-unit',basis:'piece',seconds:12},identity,'IL').source,SOURCE.historical);
  assert.equal(rateFromApproval({source:'imported',mode:'seconds-per-unit',basis:'piece',seconds:12},identity,'IL').source,SOURCE.imported);
  assert.equal(rateState(null),'missing');
  assert.equal(rateState({...localManual,value:0}),'invalid');
  assert.equal(rateState({...localManual,state:'zero',value:0}),'zero');
  assert.equal(rateState({...localManual,state:'zero',value:10}),'invalid');
  assert.equal(rateState({state:'excluded'}),'excluded');
  assert.equal(rateIdentity({...identity,productKey:'17'}),null);
  assert.equal(compatibleRates(identity,{...identity,unit:'bag'}),false);
  assert.equal(compatibleRates(fixedIdentity,{...fixedIdentity,batchSize:{quantity:200,unit:'piece'}}),false);
  assert.equal(rateFromApproval({source:'manual',mode:'fixed-occurrence',seconds:12},
    {...taskIdentity,basis:'per-occurrence',unit:'occurrence'},'IL').state,'available');
  const pinnedHistorical={source:SOURCE.historical,origin:'IL',identity,value:11};
  const localDecision=resolveRate({location:'IL',identity,local:localManual,remote:remoteRate(),confirmedMatch:true});
  assert.equal(localDecision.rate.value,15); // approved local manual is not overwritten
  assert.equal(resolveRate({location:'IL',identity,local:pinnedHistorical,remote:remoteRate(),confirmedMatch:true}).rate.value,11);
  assert.equal(resolveRate({location:'IL',identity,local:{state:'zero',value:0},remote:remoteRate(),confirmedMatch:true}).state,'zero');
  assert.equal(resolveRate({location:'IL',identity,local:{state:'excluded'},remote:remoteRate(),confirmedMatch:true}).state,'excluded');
});

test('remote fallback, proposal eligibility, fixed acceptance and circular borrowing work in both directions',()=>{
  for(const location of ['IL','NY']){
    const peer=location==='IL'?'NY':'IL';
    const remote=aggregateCompletedBatches([measure({site:peer})],completedAt);
    const manual={...localManual,origin:location};
    const peerManual={source:SOURCE.manual,origin:peer,identity,value:7};
    const resolve=(local,remoteRate,confirmedMatch=true)=>resolveRate({location,identity,local,remote:remoteRate,confirmedMatch});
    assert.equal(resolve(null,null).state,'missing');
    assert.equal(resolve(null,remote,false).state,'missing');
    assert.equal(resolve(null,remote).rate.source,SOURCE.remoteMeasured);
    assert.equal(resolve(null,peerManual).rate.source,SOURCE.remoteManual);
    assert.equal(resolve(manual,peerManual).proposal,null);
    assert.equal(resolve(manual,remote).proposal.proposed.value,remote.value);
    assert.equal(resolve({...manual,value:0},remote).state,'invalid');
    assert.equal(resolve({state:'invalid'},remote).localState,'invalid');
    assert.equal(resolve(null,{...remote,source:SOURCE.remoteMeasured}).state,'missing');
    assert.equal(eligibleOrigin(resolve(null,remote).rate,location,identity),false);
    const pinned={...remote,source:SOURCE.acceptedRemote,originSource:SOURCE.completed,
      approval:{decisionId:randomUUID(),approvedAt:completedAt,evidenceRevision:remote.evidenceRevision}};
    assert.equal(resolve(pinned,remote).proposal,null);
    const next=aggregateCompletedBatches([measure({site:peer,seconds:1200})],completedAt);
    assert.equal(resolve(pinned,next).rate.value,remote.value);
    assert.equal(resolve(pinned,next).proposal.proposed.value,next.value);
    assert.equal(eligibleOrigin(pinned,location,identity),false);
    assert.equal(resolve(null,{...remote,identity:{...identity,unit:'bag'}}).state,'missing');
    assert.equal(resolve(manual,{...remote,sample:{...remote.sample,batchCount:0}}).proposal,null);
  }
  const legacy={origin:'NY',source:SOURCE.historical,identity:taskIdentity,value:2,sample:{personSeconds:20,quantity:10}};
  const taskManual={...localManual,identity:taskIdentity};
  assert.equal(resolveRate({location:'IL',identity:taskIdentity,remote:legacy,confirmedMatch:true}).rate.originSource,SOURCE.historical);
  assert.equal(resolveRate({location:'IL',identity:taskIdentity,local:taskManual,remote:legacy,confirmedMatch:true}).proposal,null);
  assert.equal(eligibleOrigin({...legacy,source:SOURCE.imported},'NY',taskIdentity),false);
});

test('read-only calculation adapter uses existing batch evidence and leaves forecast snapshots and labor records intact',async()=>{
  const input=fixture(), db=new DatabaseSync(':memory:');
  try{
    db.exec('CREATE TABLE production_labor_sessions(id TEXT,employee_id INTEGER,item_id INTEGER,batch_id TEXT,started_at TEXT,finished_at TEXT,active_ms INTEGER,status TEXT,review_status TEXT,revision INTEGER)');
    const session=input.sessions[0];db.prepare('INSERT INTO production_labor_sessions VALUES (?,?,?,?,?,?,?,?,?,?)').run(...Object.values(session));
    db.exec('CREATE TABLE production_forecast_snapshots(batch_id TEXT,item_id INTEGER)');
    db.prepare('INSERT INTO production_forecast_snapshots VALUES (?,?)').run(input.detail.batch.id,itemId);
    const before=JSON.stringify(input.detail.history), records=db.prepare('SELECT * FROM production_labor_sessions').all();
    const service=createCompletedBatchAverages({allSql:async(sql,args=[])=>db.prepare(sql).all(...args),
      outstanding:{details:async()=>input.detail},evidence:{},clock:()=>new Date(completedAt)});
    const result=await service({location:'IL',identity,localItemId:itemId,localScope:input.localScope});
    assert.equal(result.rate.value,10);assert.deepEqual(result.excluded,[]);
    assert.equal(JSON.stringify(input.detail.history),before);
    assert.deepEqual(db.prepare('SELECT * FROM production_labor_sessions').all(),records);
    const other={...session,id:randomUUID(),batch_id:randomUUID()};
    db.prepare('INSERT INTO production_labor_sessions VALUES (?,?,?,?,?,?,?,?,?,?)').run(...Object.values(other));
    const blocked=await service({location:'IL',identity,localItemId:itemId,localScope:input.localScope});
    assert.equal(blocked.rate,null);assert.deepEqual(blocked.excluded,['unreliable_labor']);
  }finally{db.close();}
});

test('standardized operational completion can establish measured labor without a forecast',()=>{
  const {standardizedEligibility,standardizedMeasurementScope}=require('../server/production-average-measurements');
  const {createHash}=require('node:crypto');
  const sample=fixture(),{detail,sessions}=sample;
  detail.batch.quantity=100;
  detail.batch.profileVersionId=profileId;
  detail.batch.processPlan={profileVersionId:profileId,processes:[{id:requirementId,key:'counted',applicable:true}]};
  Object.assign(detail.batch.requirements[0],{processKey:'counted',measurementScope:'scope'});
  detail.measurementProfile={id:profileId,item_id:itemId,config:{standardized:true,processConfirmed:true,batchQuantity:100,batchBasis:{confirmed:true,unit:'piece'}},requirements:[{id:requirementId,processKey:'counted',phase:'Packaging',reviewed:true,disposition:'included',labor:{method:'quantity'},taskBasis:{confirmed:true,unit:'piece'},timingBasis:{confirmed:true,unit:'piece'},outputBasis:{confirmed:true,unit:'piece'},scheduleConversion:{method:'unit',factor:1,rounding:'exact',confirmed:true},outputConversion:{method:'unit',factor:1,rounding:'exact',confirmed:true}}]};
  detail.history=[];detail.progress.finalizedComplete=false;
  detail.checklistConfirmations=[];
  sample.localScope=standardizedMeasurementScope(detail.batch.processPlan,'piece');
  assert.equal(standardizedEligibility(detail,sessions).eligible,false);
  detail.checklistConfirmations=[{laborEntries:[{id:requirementId,scope:'scope',basis:'person-hours',seconds:1200,
    sessionFingerprint:createHash('sha256').update(JSON.stringify(sessions)).digest('hex')}]}];
  assert.equal(standardizedEligibility(detail,sessions).eligible,true);
  assert.equal(completedBatchSample(sample).personSeconds,1200);
  assert.equal(standardizedEligibility(detail,sessions,true).eligible,false);
  const entry=detail.checklistConfirmations[0].laborEntries[0];
  entry.seconds=500;
  assert.match(standardizedEligibility(detail,sessions).reasons.join(),/unresolved_labor_overlap/);
  entry.seconds=1200;
  assert.equal(standardizedEligibility(detail,[{...sessions[0],revision:2}]).eligible,false);
  const history=detail.output.history;
  detail.output.history=history.filter(row=>row.kind!=='accepted');
  assert.match(standardizedEligibility(detail,sessions).reasons.join(),/unresolved_quantity/);
  detail.output.history=history;
  detail.measurementProfile.config.processConfirmed=false;
  assert.match(standardizedEligibility(detail,sessions).reasons.join(),/unconfirmed_production_scope/);
  detail.measurementProfile.config.processConfirmed=true;
  detail.actual.finalized=null;
  entry.sessionFingerprint=createHash('sha256').update('[]').digest('hex');
  assert.equal(standardizedEligibility(detail,[]).eligible,true);
  entry.seconds=0;
  assert.match(standardizedEligibility(detail,[]).reasons.join(),/zero_total_labor/);
  entry.seconds=1200;

  detail.batch.requirements[0].status='ready';
  assert.equal(standardizedEligibility(detail,sessions).eligible,false);
});
