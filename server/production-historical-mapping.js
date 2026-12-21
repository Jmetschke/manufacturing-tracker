const {randomUUID}=require('node:crypto');
const {uuid}=require('./production-identity');
const {fingerprint}=require('./production-rate-catalog');
const {history,summarize}=require('./production-readiness-history');
const config=require('./production-requirement-config');
const {standard,PROCESSES}=require('./standard-processes');
const {nonProductionBatchItemNames}=require('../public/production-calendar-config');
const {fail,text,date,amount,basis,conversion,calculated,bindConversion}=config;

function contribution(component,scheduled,sourceBasis){
  if(component.sourceBasis.unit!==sourceBasis.unit||!component.sourceBasis.confirmed||!sourceBasis.confirmed)throw fail('The mapped scheduled quantity basis changed. Review the mapping.');
  const quantity=calculated(component.conversion,scheduled,sourceBasis,component.timingBasis,true);
  const seconds=quantity*component.sample.secondsPerUnit;
  if(!Number.isFinite(seconds)||seconds<0)throw fail('Mapped labor exceeds the supported range.');
  return {...component,quantity,seconds};
}
function mappedLabor(approval,scheduled,sourceBasis){
  if(!approval?.components?.length||!scheduled||!sourceBasis?.confirmed)return null;
  const contributions=approval.components.map(component=>contribution(component,scheduled,sourceBasis));
  return {contributions,seconds:contributions.reduce((sum,row)=>sum+row.seconds,0)};
}
function createHistoricalMapping({location,allSql,getSql,runSql,withTransaction,findProfile,requireAdmin,clock=()=>new Date()}){
  const site=location||'local';
  async function initialize(){
    await runSql(`CREATE TABLE IF NOT EXISTS production_historical_mapping_events(
      location TEXT NOT NULL,item_id INTEGER NOT NULL,task_id INTEGER NOT NULL,revision INTEGER NOT NULL,
      id TEXT NOT NULL UNIQUE, status TEXT NOT NULL CHECK(status IN ('mapped','excluded','deferred','inactive')),
      recorded_at TEXT NOT NULL,actor TEXT NOT NULL,request_id TEXT NOT NULL UNIQUE,request_hash TEXT NOT NULL,payload TEXT NOT NULL,
      PRIMARY KEY(location,item_id,task_id,revision))`);
    for(const operation of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS production_historical_mapping_no_${operation.toLowerCase()} BEFORE ${operation} ON production_historical_mapping_events BEGIN SELECT RAISE(ABORT,'Historical mapping history is retained'); END`);
  }
  const parse=row=>{const {payload,request_hash,...rest}=row;return {...rest,evidence:JSON.parse(payload)};};
  async function events(itemId,tx){return (await allSql('SELECT * FROM production_historical_mapping_events WHERE location=? AND item_id=? ORDER BY task_id,revision',[site,itemId],tx)).map(parse);}
  function latest(rows){return new Map(rows.map(row=>[row.task_id,row]));}
  async function product(itemId,tx){
    if(!Number.isSafeInteger(itemId)||itemId<1)throw fail('Choose a production item.');
    const item=await getSql('SELECT id,name FROM items WHERE id=?',[itemId],tx);
    if(!item||[...nonProductionBatchItemNames].some(name=>name.toLowerCase()===item.name.toLowerCase()))throw fail('Choose a manufacturing item.');return item;
  }
  async function tasks(itemId,tx){return allSql(`SELECT DISTINCT t.id,t.name FROM tasks t WHERE t.id IN (
    SELECT task_id FROM time_logs WHERE item_id=? UNION SELECT task_id FROM item_task_assignments WHERE item_id=?
    UNION SELECT task_id FROM production_historical_mapping_events WHERE location=? AND item_id=?) ORDER BY t.name,t.id`,[itemId,itemId,site,itemId],tx);}
  async function samples(item,from,to,tx){
    const args=[item.id,...[from,to].filter(Boolean)];
    const [totals,sourceRows]=await Promise.all([history((sql,params)=>allSql(sql,params,tx),from,to),allSql(`SELECT id,task_id,work_date,employee,start_time,end_time,duration_seconds,quantity FROM time_logs WHERE item_id=?
      ${from?'AND work_date>=?':''} ${to?'AND work_date<=?':''} ORDER BY id`,args,tx)]);
    const result=new Map();
    for(const row of totals.filter(row=>row.item_id===item.id&&row.matched_task!=null)){
      const sample=summarize([row],new Map([[item.id,item]]));
      result.set(row.task_id,{...sample,evidenceRevision:fingerprint([sample,sourceRows.filter(log=>log.task_id===row.task_id)])});
    }
    return result;
  }
  const missingSample=()=>({secondsPerUnit:null,seconds:0,quantity:0,valid:0,first:null,last:null,evidenceRevision:null});
  function sampleIssues(sample){
    const issues=[];
    if(!(sample.secondsPerUnit>0))issues.push('No usable ended historical timing records.');
    if(sample.overlap||sample.shared_quantity)issues.push('Potential overlapping timers or repeated shared quantities. Correct or narrow the evidence before approving a combined estimate.');
    if(sample.ambiguous_employee||sample.invalid_interval||sample.ambiguous_date)issues.push('Unresolved employee, date or interval evidence. Correct or narrow the sample before approving a combined estimate.');
    return issues;
  }
  async function view(itemId,versionId,tx){
    const item=await product(itemId,tx),version=await findProfile(versionId,tx);
    if(version.item_id!==itemId||!standard(version))throw fail('Choose a standardized profile for this product.');
    const [catalog,historyRows,data]=await Promise.all([tasks(itemId,tx),events(itemId,tx),samples(item,null,null,tx)]);
    const current=latest(historyRows);
    return {item,versionId,profileStatus:version.status,config:version.config,processes:version.requirements.map(req=>({id:req.id,key:req.processKey,name:req.name,applicable:req.disposition==='included',method:req.labor.method})),
      tasks:catalog.map(task=>({ ...task,sample:data.get(task.id)||missingSample(),mapping:current.get(task.id)||null,
        timingEvidence:historyRows.findLast(row=>row.task_id===task.id&&row.status==='mapped')?.evidence||null })),history:historyRows};
  }
  async function mappingPreview(itemId,body,tx){
    const item=await product(itemId,tx),version=await findProfile(body.versionId,tx);
    if(version.item_id!==itemId||!standard(version))throw fail('Choose a standardized profile for this item.');
    const [catalog,historyRows]=await Promise.all([tasks(itemId,tx),events(itemId,tx)]),current=latest(historyRows);
    const task=catalog.find(row=>row.id===body.taskId),prior=current.get(body.taskId);
    if(!task||!['mapped','excluded','deferred','inactive'].includes(body.status))throw fail('Choose an individual historical task and mapping decision.');
    if((prior?.revision||0)!==body.revision)throw fail('Historical mapping changed. Refresh before reviewing.',409);
    if(body.status==='inactive'&&!prior)throw fail('Choose an existing mapping to deactivate.');
    const reason=text(body.reason,1000),reviewer=text(body.reviewer,120)||'Shared administrator';
    const from=date(body.from),to=date(body.to);if(from&&to&&from>to)throw fail('Choose a valid sample date range.');
    const sample=(await samples(item,from,to,tx)).get(task.id)||missingSample();
    const value={taskId:task.id,taskName:task.name,profileVersionId:version.id,status:body.status,reason,reviewer,from,to,sample};
    const issues=[];
    if(body.status==='mapped'){
      const process=version.requirements.find(req=>req.processKey===body.processKey&&req.disposition==='included');
      if(!process)throw fail('Choose an applicable standardized process.');
      // The task relationship is valid independently of its timing evidence.
      // Reuse only a previously confirmed unit, or a unit explicitly declared
      // for this historical activity. A matching product unit alone is not evidence.
      const old=(prior?.status==='mapped'?prior:historyRows.findLast(row=>row.task_id===task.id&&row.status==='mapped'))?.evidence||{},sourceBasis=version.config.batchBasis;
      const timingBasis=basis(Object.hasOwn(body,"timingBasis")?body.timingBasis:old.timingBasis);
      let rule=conversion(Object.hasOwn(body,"conversion")?body.conversion:old.conversion);
      if(timingBasis.confirmed&&sourceBasis.confirmed&&timingBasis.unit===sourceBasis.unit&&(!rule||(rule.method==='unit'&&rule.rounding==='exact'))){
        rule=conversion({method:'unit',factor:1,rounding:'exact',confirmed:true});
      }
      rule=bindConversion(rule,sourceBasis,timingBasis);
      const alternativeGroup=text(body.alternativeGroup,120),alternativeMethod=text(body.alternativeMethod,120);
      if(Boolean(alternativeGroup)!==Boolean(alternativeMethod))throw fail('Provide both the alternative workflow group and selected method.');
      if(alternativeGroup&&[...current.values()].some(row=>row.status==='mapped'&&row.task_id!==task.id&&(row.evidence.alternativeGroup||'').toLowerCase()===alternativeGroup.toLowerCase()&&(row.evidence.alternativeMethod||'').toLowerCase()!==alternativeMethod.toLowerCase()))throw fail('Mutually exclusive alternative methods cannot both contribute. Exclude or deactivate the other method first.',409);
      const distinctLabor=Object.hasOwn(body,'distinctLabor')?body.distinctLabor===true:old.distinctLabor===true;
      Object.assign(value,{processKey:process.processKey,processId:process.id,sourceBasis,timingBasis,conversion:rule,distinctLabor,alternativeGroup,alternativeMethod,quantity:null});
      issues.push(...sampleIssues(sample));
      if(sample.secondsPerUnit>0){
        if(!sourceBasis.confirmed||!timingBasis.confirmed||!rule?.confirmed||!version.config.batchQuantity)issues.push('Confirm the recorded measurement unit and quantity conversion.');
        else {
          value.quantity=calculated(rule,amount(version.config.batchQuantity),sourceBasis,timingBasis,true);
          if(!(value.quantity>0))issues.push('The conversion produces no positive historical labor quantity.');
        }
        if(!distinctLabor)issues.push('Review whether this historical activity represents distinct labor.');
      }
    }
    return {token:fingerprint([site,itemId,version.id,version.revision,historyRows.map(row=>row.id),value,issues]),value,issues};
  }
  async function decide(itemId,body){
    if(!uuid(body.requestId)||body.confirmed!==true||!text(body.reason,1000))throw fail('Confirm the individual mapping and reason.');
    const digest=fingerprint(body);
    return withTransaction(async tx=>{
      const existing=await getSql('SELECT id,request_hash FROM production_historical_mapping_events WHERE location=? AND request_id=?',[site,body.requestId],tx);
      if(existing){if(existing.request_hash!==digest)throw fail('Request already used for another mapping.',409);return {id:existing.id};}
      const preview=await mappingPreview(itemId,body,tx);if(preview.token!==body.token)throw fail('Mapping or historical evidence changed. Preview again.',409);
      const id=randomUUID();await runSql('INSERT INTO production_historical_mapping_events VALUES (?,?,?,?,?,?,?,?,?,?,?)',
        [site,itemId,body.taskId,body.revision+1,id,body.status,clock().toISOString(),body.reviewer?.trim()?'admin · declared reviewer: '+preview.value.reviewer:'admin · shared administrator',body.requestId,digest,JSON.stringify({...preview.value,issues:preview.issues})],tx);return {id};
    });
  }
  async function processPreview(version,requirementId,scheduled,tx,proposed=null){
    if(!standard(version))throw fail('Choose a standardized profile.');
    const req=version.requirements.find(row=>row.id===requirementId&&row.disposition==='included');if(!req)throw fail('Choose an applicable process.');
    const item=await product(version.item_id,tx),quantity=amount(scheduled),[catalog,historyRows]=await Promise.all([tasks(item.id,tx),events(item.id,tx)]),current=latest(historyRows);
    if(proposed)for(const [id,row] of proposed)current.set(id,row);
    const components=[],issues=[],excluded=[],unmapped=[],other=[];const cache=new Map();
    for(const task of catalog){
      const row=current.get(task.id);
      if(row?.status==='excluded'){excluded.push(task.name);continue;}
      if(row?.status!=='mapped'){unmapped.push(task.name);continue;}
      const value=row.evidence;
      if(!version.requirements.some(req=>req.processKey===value.processKey&&req.id===value.processId&&req.disposition==='included')){unmapped.push(task.name+' · mapping no longer applicable');continue;}
      if(value.processKey!==req.processKey){other.push(task.name);continue;}
      const range=JSON.stringify([value.from,value.to]);if(!cache.has(range))cache.set(range,await samples(item,value.from,value.to,tx));
      const currentSample=cache.get(range).get(task.id)||missingSample();
      const warnings=sampleIssues(currentSample);
      const hasTiming=currentSample.secondsPerUnit>0;
      const sourceBasis=version.config.batchBasis;
      const sourceMatches=value.sourceBasis?.confirmed&&sourceBasis.confirmed&&value.sourceBasis.unit===sourceBasis.unit;
      const needsMeasurement=hasTiming&&(!sourceMatches||!value.timingBasis?.confirmed||!value.conversion?.confirmed);
      const canConfirmMatching=needsMeasurement&&sourceBasis.confirmed&&Boolean(sourceBasis.unit)&&
        (!value.timingBasis?.unit||value.timingBasis.unit===sourceBasis.unit)&&
        (!value.conversion||(value.conversion.method==='unit'&&value.conversion.rounding==='exact'));
      if(value.sample?.evidenceRevision!==currentSample.evidenceRevision)warnings.push('Historical evidence changed. Review the current sample and save this mapping again.');
      if(!value.distinctLabor&&hasTiming)warnings.push('Confirm that this task represents distinct labor, or exclude overlapping work.');
      if(needsMeasurement)warnings.push('Confirm what one recorded unit represents for this task and how it relates to the standard batch unit.');
      const component={mappingId:row.id,mappingRevision:row.revision,taskId:task.id,taskName:task.name,sourceBasis:value.sourceBasis,timingBasis:value.timingBasis,
        conversion:value.conversion,sample:value.sample,alternativeGroup:value.alternativeGroup,alternativeMethod:value.alternativeMethod,
        review:{hasTiming,needsMeasurement,canConfirmMatching,suggestedUnit:value.timingBasis?.unit||sourceBasis.unit||null,currentSample,
          processKey:value.processKey,distinctLabor:value.distinctLabor,from:value.from??null,to:value.to??null}};
      try{if(warnings.length)components.push({...component,quantity:null,seconds:null,issues:warnings});else components.push({...contribution(component,quantity,version.config.batchBasis),issues:[]});}
      catch(error){components.push({...component,quantity:null,seconds:null,issues:[error.message]});}
    }
    if(unmapped.length)issues.push('Review unmapped or deferred historical activities before approving a complete process estimate.');
    if(!components.length)issues.push('No confirmed historical activities contribute to this process.');
    const withoutTiming=components.filter(row=>!row.review.hasTiming).length;
    const needsMeasurement=components.filter(row=>row.review.needsMeasurement).length;
    const otherUnresolved=components.filter(row=>row.seconds==null&&row.review.hasTiming&&!row.review.needsMeasurement).length;
    if(withoutTiming)issues.push(withoutTiming+' mapped '+(withoutTiming===1?'task has':'tasks have')+' no usable historical timing.');
    if(needsMeasurement)issues.push(needsMeasurement+' mapped '+(needsMeasurement===1?'task needs':'tasks need')+' measurement confirmation.');
    if(otherUnresolved)issues.push(otherUnresolved+' mapped '+(otherUnresolved===1?'task needs':'tasks need')+' historical evidence or labor review.');
    if(req.labor.method!=='fixed-batch')issues.push('Configure the process as fixed-batch labor before approving a combined mapped estimate.');
    const known=components.filter(row=>row.seconds!=null),knownSeconds=known.length?known.reduce((sum,row)=>sum+row.seconds,0):null;
    if(!(knownSeconds>0))issues.push('No positive mapped labor estimate.');
    return {profileId:version.id,requirementId,quantity,sourceBasis:version.config.batchBasis,components,knownSeconds,totalSeconds:issues.length?null:knownSeconds,
      excluded,unmapped,other,issues,counts:{mapped:components.length,contributing:known.length,withoutTiming,needsMeasurement,otherUnresolved},token:fingerprint([site,version.id,version.revision,requirementId,quantity,components,unmapped,excluded,other,issues])};
  }
  async function draftPreview(itemId,body){
    const version=await findProfile(body.versionId);
    if(version.item_id!==itemId||!standard(version)||!Array.isArray(body.proposals)||body.proposals.length>150||
      new Set(body.proposals.map(row=>row.taskId)).size!==body.proposals.length)throw fail('Choose a standardized profile and distinct historical tasks.');
    const proposed=new Map(),errors=[];
    for(const row of body.proposals){
      try{
        const result=await mappingPreview(itemId,{...row,versionId:version.id});
        proposed.set(row.taskId,{id:'preview:'+row.taskId,revision:row.revision+1,status:row.status,evidence:result.value});
      }catch(error){if(!error.status)throw error;errors.push({taskId:row.taskId,message:error.message});}
    }
    const groups=new Map();
    for(const row of proposed.values())if(row.status==='mapped'&&row.evidence.alternativeGroup){
      const key=row.evidence.alternativeGroup.toLowerCase(),method=row.evidence.alternativeMethod.toLowerCase();
      if(groups.has(key)&&groups.get(key)!==method)errors.push({taskId:row.evidence.taskId,message:'Alternative methods cannot both contribute.'});
      groups.set(key,method);
    }
    const processes=[],quantity=body.quantity===undefined?version.config.batchQuantity:amount(body.quantity);
    if(quantity)for(const req of version.requirements.filter(row=>row.disposition==='included')){
      const value=await processPreview(version,req.id,quantity,undefined,proposed);
      if(errors.length){value.totalSeconds=null;value.issues.push('Review unsaved mapping issues.');}
      delete value.token;processes.push(value);
    }
    return {provisional:body.proposals.length>0,errors,processes};
  }
  async function approval(version,req,body,tx){
    if(req.approval&&req.approval.source!=='mapped')throw fail('The existing approved local rate takes precedence.');
    const reviewer=text(body.reviewer,120)||'Shared administrator';
    const preview=await processPreview(version,req.id,version.config.batchQuantity,tx);
    if(preview.token!==body.token||!(preview.totalSeconds>0))throw fail('Review a current complete mapped process estimate before approval.',409);
    return {source:'mapped',name:'Mapped Historical Estimate',reviewer,seconds:preview.totalSeconds,eligibility:'Individually reviewed historical activities and quantity conversions',warnings:[],
      components:preview.components.map(({quantity,seconds,issues,review,...component})=>component),standardQuantity:preview.quantity,sourceBasis:preview.sourceBasis,evidenceRevision:preview.token,
      sample:{quantity:preview.quantity,seconds:preview.totalSeconds,entries:preview.components.reduce((sum,row)=>sum+row.sample.valid,0)}};
  }
  function register(app){
    const route=(method,path,handler)=>app[method]('/admin/historical-task-mapping'+path,async(req,res)=>{if(!requireAdmin(req,res))return;res.set('Cache-Control','no-store');
      try{res.json(await handler(req));}catch(error){res.status(error.status||500).json({message:error.status?error.message:'Historical task mapping unavailable.'});}});
    route('get','/:item',req=>view(Number(req.params.item),req.query.versionId));
    route('post','/:item/preview',req=>mappingPreview(Number(req.params.item),req.body||{}));
    route('post','/:item/draft-preview',req=>draftPreview(Number(req.params.item),req.body||{}));
    route('post','/:item/decision',req=>decide(Number(req.params.item),req.body||{}));
    route('post','/:item/process-preview',async req=>{const version=await findProfile(req.body?.versionId);if(version.item_id!==Number(req.params.item))throw fail('Choose a profile for this product.');return processPreview(version,req.body.requirementId,req.body.quantity);});
  }
  return {initialize,view,mappingPreview,decide,processPreview,approval,register};
}
module.exports={createHistoricalMapping,mappedLabor,contribution};
