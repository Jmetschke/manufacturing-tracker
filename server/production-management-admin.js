const {fail,text}=require('./production-requirement-config');
const {unique}=require('../public/product-name-list');
const nonproduction=new Set([...require('../public/production-calendar-config').nonProductionBatchItemNames].map(name=>name.toLowerCase()));
const {activeDays}=require('./legacy-task-archive');
function create({allSql,getSql,runSql,withTransaction,adaptive,outstanding,policy,aliases,normalizeMetrcName,normalizeProductionCompany,requireAdmin,location,clock=()=>new Date()}){
  const originalAliases={...aliases};
  async function refreshAliases(){
    const rows=await allSql('SELECT h.previous_name,i.name FROM production_catalog_name_history h JOIN items i ON i.id=h.item_id');
    const current=new Map(rows.map(row=>[row.previous_name,row.name]));
    for(const [name,target] of Object.entries(originalAliases))aliases[name]=current.get(target)||target;
    for(const [name,target] of current)aliases[name]=target;
  }
  async function initialize(){await runSql('CREATE TABLE IF NOT EXISTS production_catalog_name_history(previous_name TEXT COLLATE NOCASE PRIMARY KEY,item_id INTEGER NOT NULL,recorded_at TEXT NOT NULL)');await refreshAliases();}
  async function recordRename(id,oldName,newName,tx){
    const current=await getSql('SELECT name FROM items WHERE id=?',[id],tx);if(!current||current.name!==oldName)throw fail('The product name changed after review. Reload the import or product before saving.',409);
    if(oldName===newName)return;
    const reserved=await getSql('SELECT item_id FROM production_catalog_name_history WHERE previous_name=? COLLATE NOCASE',[newName],tx);
    if(reserved&&reserved.item_id!==id)throw fail('This name belongs to a different historical production product.',409);
    await runSql('INSERT OR IGNORE INTO production_catalog_name_history VALUES (?,?,?)',[oldName,id,clock().toISOString()],tx);
  }
  const today=()=>new Intl.DateTimeFormat('en-CA',{timeZone:location==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(clock());
  async function portfolio(includeReconciliation=true){
    const [items,metrc,configuration,batches,settings]=await Promise.all([allSql('SELECT id,name,production_company,alternate_names FROM items ORDER BY name,id'),allSql('SELECT item_id,metrc_name FROM item_metrc_names ORDER BY metrc_name'),adaptive.context(),outstanding.readinessBatches(),policy.current()]);
    const aliasMap=new Map();for(const row of metrc){if(!aliasMap.has(row.item_id))aliasMap.set(row.item_id,[]);aliasMap.get(row.item_id).push(row.metrc_name);}
    const corrections=includeReconciliation?await outstanding.incompleteDataBatches(batches):[],day=today(),products=[];
    for(const item of items.filter(row=>!nonproduction.has(row.name.toLowerCase()))){
      const model=await adaptive.productSummary(item.id,configuration),calendarAliases=Object.entries(aliases).filter(([,target])=>target===item.name).map(([name])=>name),required=model.rows.filter(row=>row.applicable),known=required.filter(row=>row.effective&&Number.isFinite(row.effective.fixedSeconds)&&Number.isFinite(row.effective.secondsPerUnit)),issues=[];
      if(!model.quantity)issues.push(['quantity','Standard quantity']);if(!model.unit)issues.push(['unit','Measurement unit']);if(known.length<required.length)issues.push(['rates',`${required.length-known.length} process estimate${required.length-known.length===1?'':'s'}`]);
      const reconciliation=corrections.filter(row=>row.itemId===item.id),eligible=batches.filter(row=>row.itemId===item.id),active=eligible.filter(row=>!row.closed&&!row.historical&&!row.missingCalendar&&!row.duplicate);
      const scheduled=active.flatMap(row=>{const dates=row.scheduledTasks?.filter(task=>!task.completed).flatMap(task=>activeDays({...task,scheduleDate:task.date},row.cookDate).map(entry=>entry.date))||[];return dates.length?dates:[row.cookDate];});
      const nextDate=scheduled.filter(date=>date>=day).sort()[0]||null,missingBatches=active.filter(row=>row.requirements.some(req=>req.processKey&&req.forecast==null&&!['completed','closed','cancelled','not_applicable'].includes(req.status))),activeMissing=missingBatches.length;
      const status=!issues.length&&required.length?'ready':known.length||model.quantity?'partial':'not_ready';
      products.push({...item,calendarAliases,metrc_names:aliasMap.get(item.id)||[],quantity:model.quantity,unit:model.unit,unitLocked:model.unitLocked,applicabilityLocked:model.applicabilityLocked,token:model.token,profile:model.profile,processes:model.rows,required:required.length,sufficientlyConfigured:known.length,status,issues,reconciliationCount:reconciliation.length,reconciliationBatchIds:reconciliation.map(row=>row.id),nextDate,scheduledDates:[...new Set(scheduled)].sort(),activeCount:active.length,activeMissing,missingBatchIds:missingBatches.map(row=>row.id),eligibleBatchCount:eligible.length,upcomingAttention:Boolean(nextDate&&(status!=='ready'||activeMissing))});
    }
    products.sort((a,b)=>Number(b.upcomingAttention||b.activeMissing>0)-Number(a.upcomingAttention||a.activeMissing>0)||Number(Boolean(b.nextDate))-Number(Boolean(a.nextDate))||(a.nextDate||'9999').localeCompare(b.nextDate||'9999')||a.name.localeCompare(b.name));
    return {products,policy:settings,today:day,eligibleBatches:batches.map(row=>({id:row.id,itemId:row.itemId,originalDate:row.originalCookDate,date:row.cookDate}))};
  }
  async function saveIdentity(itemId,body){
    if(itemId!==null&&(!Number.isSafeInteger(itemId)||itemId<=0))throw fail('Choose a production product.');
    const name=text(body.name,240),company=normalizeProductionCompany(body.production_company);
    if(Array.isArray(body.alternate_names)&&body.alternate_names.length>150)throw fail('Enter up to 150 alternate names.');
    const alternate=Array.isArray(body.alternate_names)?text(unique(body.alternate_names.map(value=>text(value,3000))).join('\n'),3000):text(body.alternate_names,3000);
    if(!name||!company||nonproduction.has(name.toLowerCase()))throw fail('Enter a production product name and company.');
    if(!Array.isArray(body.metrc_names)||body.metrc_names.length>150)throw fail('Enter a list of METRC names.');
    const names=unique(body.metrc_names.map(value=>text(value,240))).map(value=>[normalizeMetrcName(value),value]);
    const result=await withTransaction(async tx=>{
      const prior=itemId?await getSql('SELECT id,name FROM items WHERE id=?',[itemId],tx):null;
      if(itemId&&!prior)throw fail('Product not found.',404);
      if(await getSql('SELECT id FROM items WHERE lower(name)=lower(?) AND id<>?',[name,itemId||0],tx))throw fail('A product with this name already exists.',409);
      const reserved=await getSql('SELECT item_id FROM production_catalog_name_history WHERE previous_name=? COLLATE NOCASE',[name],tx);
      if(reserved&&reserved.item_id!==itemId)throw fail('This name belongs to a different historical production product.',409);
      for(const [normalized] of names){if(await getSql('SELECT item_id FROM item_metrc_names WHERE normalized_name=? AND item_id<>?',[normalized,itemId||0],tx))throw fail('A METRC name is already associated with another product.',409);}
      if(prior){await recordRename(itemId,prior.name,name,tx);await runSql('UPDATE items SET name=?,production_company=?,alternate_names=? WHERE id=?',[name,company,alternate,itemId],tx);}
      else{const saved=await runSql('INSERT INTO items (name,production_company,alternate_names) VALUES (?,?,?)',[name,company,alternate],tx);itemId=saved.lastID;}
      const existing=await allSql('SELECT normalized_name,metrc_name FROM item_metrc_names WHERE item_id=?',[itemId],tx),desired=new Map(names);
      for(const old of existing)if(!desired.has(old.normalized_name)||desired.get(old.normalized_name)!==old.metrc_name)await runSql('DELETE FROM item_metrc_names WHERE item_id=? AND normalized_name=?',[itemId,old.normalized_name],tx);
      for(const [normalized,value] of names)if(!existing.some(row=>row.normalized_name===normalized&&row.metrc_name===value))await runSql('INSERT INTO item_metrc_names (item_id,metrc_name,normalized_name) VALUES (?,?,?)',[itemId,value,normalized],tx);
      if(existing.some(row=>!desired.has(row.normalized_name)))await runSql('DELETE FROM active_sku_selections WHERE item_id=? AND sku_tag NOT IN (SELECT sku_tag FROM active_skus WHERE normalized_name IN (SELECT normalized_name FROM item_metrc_names WHERE item_id=?))',[itemId,itemId],tx);
      return {id:itemId,name,production_company:company};
    });await refreshAliases();return result;
  }
  function register(app){const route=(method,path,handler)=>app[method]('/admin/production-management'+path,async(req,res)=>{if(!requireAdmin(req,res))return;res.set('Cache-Control','no-store');try{res.json(await handler(req));}catch(error){if(!error.status)console.error('Production management:',error.message);res.status(error.status||500).json({message:error.status?error.message:'Production management is temporarily unavailable.'});}});route('get','/portfolio',req=>portfolio(req.query.view!=='catalog'));route('get','/readiness-settings',async()=>({current:await policy.current(),history:await policy.history()}));route('post','/readiness-settings',req=>policy.save(req.body||{}));route('post','/items',req=>saveIdentity(null,req.body||{}));route('put','/items/:id',req=>saveIdentity(Number(req.params.id),req.body||{}));route('get','/items/:id/estimate',req=>adaptive.estimateProduct(Number(req.params.id),Number(req.query.quantity)));}
  return {initialize,register,recordRename,refreshAliases,portfolio};
}
module.exports={create};
