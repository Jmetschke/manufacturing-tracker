const {createHash}=require('node:crypto');
const {fail}=require('./production-requirement-config');
const hash=value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const changed=(a,b)=>a==null||b==null?a!==b:Math.abs(a-b)>.01;
const total=rows=>rows.length&&rows.every(row=>row.seconds!=null)?rows.reduce((sum,row)=>sum+row.seconds,0):null;
function calculation(before,after,kind,threshold){
  const old=new Map(before.rows.map(row=>[row.key,row]));
  const rows=after.rows.map(row=>{const prior=old.get(row.key),difference=prior?.seconds!=null&&row.seconds!=null?row.seconds-prior.seconds:null;return {key:row.key,name:row.name,previous:prior?.seconds??null,updated:row.seconds,previousSource:prior?.source||'Missing',updatedSource:row.source,original:row.original,originalProportion:row.originalProportion,allocationProportion:row.allocationProportion,difference,percent:difference!=null&&prior.seconds>0?100*difference/prior.seconds:null,changed:changed(prior?.seconds??null,row.seconds)||prior?.source!==row.source};});
  const previousTotal=total(before.rows),updatedTotal=total(after.rows),difference=previousTotal!=null&&updatedTotal!=null?updatedTotal-previousTotal:null,percent=difference!=null&&previousTotal>0?100*difference/previousTotal:null;
  const categories=[kind];
  if(kind==='overall_measurement'&&rows.some(row=>row.changed&&row.updatedSource==='Reconciled'))categories.push('proportional_reconciliation');
  if(kind==='overall_measurement'&&rows.some(row=>row.changed&&row.updatedSource==='Measured'))categories.push('measured_process');
  const redistribution=kind==='manual_allocation'&&difference!=null&&Math.abs(difference)<=.01&&rows.some(row=>row.changed&&changed(row.previous,row.updated));
  const significant=percent!=null&&Math.abs(percent)>=threshold-1e-9;
  const significantIncrease=percent!=null&&percent>=threshold-1e-9;
  const processSignificant=rows.some(row=>row.percent!=null&&Math.abs(row.percent)>=threshold-1e-9),significantProcessIncreases=rows.filter(row=>row.percent!=null&&row.percent>=threshold-1e-9).length;
  const newIssues=after.issues.filter(issue=>!before.issues.includes(issue));
  const sampleChanged=kind==='overall_measurement'&&JSON.stringify(before.sample?.revisions||[])!==JSON.stringify(after.sample?.revisions||[]);
  return {rows,previousTotal,updatedTotal,difference,percent,categories,redistribution,significant,significantIncrease,processSignificant,significantProcessIncreases,threshold,newIssues,notify:rows.some(row=>row.changed)||newIssues.length>0||sampleChanged};
}
// Only product-scoped calculation evidence is retained. Employee session details
// remain in the original immutable batch review records.
function compactContext(data,itemId){
  return {events:data.events.filter(row=>row.item_id===itemId).map(({payload,...row})=>row),full:[...data.full.values()].filter(row=>row.itemId===itemId).map(({sessions,...row})=>row),setting:data.settings.get(itemId)||null};
}
function replaceContext(data,itemId,saved){
  const full=new Map([...data.full].filter(([,row])=>row.itemId!==itemId));for(const record of saved.full)full.set(record.batchId,record);
  const settings=new Map(data.settings);if(saved.setting)settings.set(itemId,saved.setting);else settings.delete(itemId);
  return {...data,events:[...data.events.filter(row=>row.item_id!==itemId),...saved.events],full,settings};
}
function capacityImpact(before,after){
  const old=new Map(before.days.map(day=>[day.date,day]));const days=after.days.map(day=>{const prior=old.get(day.date);return {date:day.date,previousDemand:prior?.scheduled??null,updatedDemand:day.scheduled,available:day.available,previousShortage:prior?.capacity.shortage??null,updatedShortage:day.capacity.shortage,availabilityComplete:day.availabilityComplete,demandComplete:day.demandComplete,newShortage:prior?.capacity.shortage===0&&day.capacity.shortage>0};});
  return {previousScheduled:before.weekly.scheduled,updatedScheduled:after.weekly.scheduled,previousUnscheduled:before.weekly.unallocated,updatedUnscheduled:after.weekly.unallocated,newShortages:days.filter(day=>day.newShortage),unknownDays:days.filter(day=>!day.availabilityComplete||!day.demandComplete).length,days:days.filter(day=>changed(day.previousDemand,day.updatedDemand)||changed(day.previousShortage,day.updatedShortage))};
}
function create({allSql,getSql,runSql,withTransaction,requireAdmin,location,clock=()=>new Date(),context,capacity,capacityDates=async()=>[],observe}){
  const active=new Set();
  async function initialize(){
    await runSql(`CREATE TABLE IF NOT EXISTS production_labor_calculations(id TEXT PRIMARY KEY,item_id INTEGER NOT NULL,recorded_at TEXT NOT NULL,payload TEXT NOT NULL)`);
    await runSql('CREATE INDEX IF NOT EXISTS production_labor_calculations_item ON production_labor_calculations(item_id,recorded_at)');
    await runSql('CREATE TABLE IF NOT EXISTS production_labor_calculation_acknowledgments(calculation_id TEXT PRIMARY KEY,acknowledged_at TEXT NOT NULL,actor TEXT NOT NULL)');
    await runSql('CREATE TABLE IF NOT EXISTS production_labor_calculation_impacts(calculation_id TEXT PRIMARY KEY,payload TEXT NOT NULL)');
    await runSql('CREATE TABLE IF NOT EXISTS production_labor_history_settings(id INTEGER PRIMARY KEY CHECK(id=1),threshold REAL NOT NULL,bootstrap_at TEXT NOT NULL,bootstrap_done INTEGER NOT NULL DEFAULT 0)');
    await runSql('INSERT OR IGNORE INTO production_labor_history_settings(id,threshold,bootstrap_at) VALUES (1,20,?)',[clock().toISOString()]);
    for(const table of ['production_labor_calculations','production_labor_calculation_acknowledgments','production_labor_calculation_impacts'])for(const action of ['UPDATE','DELETE'])await runSql(`CREATE TRIGGER IF NOT EXISTS ${table}_no_${action.toLowerCase()} BEFORE ${action} ON ${table} BEGIN SELECT RAISE(ABORT,'Calculation history is immutable'); END`);
  }
  const settings=tx=>getSql('SELECT * FROM production_labor_history_settings WHERE id=1',[],tx);
  async function record({id,itemId,product,batchId=null,kind,reason,before,after,evidence=null,recordedAt=clock().toISOString(),historical=false,previousContext=null,updatedContext=null},tx){
    const {threshold}=await settings(tx),change=calculation(before,after,kind,threshold);
    if(kind==='overall_measurement'&&Object.keys(evidence?.processSeconds||{}).some(key=>after.rows.some(row=>row.key===key&&row.source==='Measured'))&&!change.categories.includes('measured_process'))change.categories.push('measured_process');
    const payload={id,itemId,product,batchId,location,recordedAt,actor:historical?'Recorded administrator event':'Administrator',kind,reason,historical,quantity:after.quantity,unit:after.unit,scope:after.scope,profileId:after.profileId,before,after,evidence,...change,notify:!historical&&change.notify,impactContext:!historical&&previousContext&&updatedContext?{before:compactContext(previousContext,itemId),after:compactContext(updatedContext,itemId)}:null};
    await runSql('INSERT OR IGNORE INTO production_labor_calculations VALUES (?,?,?,?)',[id,itemId,recordedAt,JSON.stringify(payload)],tx);return id;
  }
  async function captureImpact(id){
    if(active.size)return;active.add(id);
    let completed=false;
    try{const row=await getSql('SELECT payload FROM production_labor_calculations WHERE id=?',[id]);if(!row||await getSql('SELECT 1 FROM production_labor_calculation_impacts WHERE calculation_id=?',[id]))return;
      const event=JSON.parse(row.payload);if(!event.impactContext)return;
      const now=clock(),from=new Intl.DateTimeFormat('en-CA',{timeZone:location==='NY'?'America/New_York':'America/Chicago',year:'numeric',month:'2-digit',day:'2-digit'}).format(now),to=new Date(Date.parse(from)+41*86400000).toISOString().slice(0,10),data=await context();
      const ranges=[[from,to]],dates=[...new Set(await capacityDates(event.itemId))].filter(date=>date>to).sort();
      for(const date of dates){const last=ranges.at(-1);if(date<=last[1])continue;if(Date.parse(date)-Date.parse(last[0])<42*86400000)last[1]=date;else ranges.push([date,date]);}
      const beforeData=replaceContext(data,event.itemId,event.impactContext.before),afterData=replaceContext(data,event.itemId,event.impactContext.after);
      async function project(value){const result={days:[],weekly:{scheduled:0,unallocated:null}};for(const [start,end] of ranges){const view=await capacity(start,end,value);result.days.push(...view.days);result.weekly.scheduled+=view.weekly.scheduled;if(view.weekly.unallocated!=null)result.weekly.unallocated=(result.weekly.unallocated||0)+view.weekly.unallocated;}return result;}
      const before=await project(beforeData),after=await project(afterData);
      await runSql('INSERT OR IGNORE INTO production_labor_calculation_impacts VALUES (?,?)',[id,JSON.stringify({from,to:ranges.at(-1)[1],ranges,capturedAt:now.toISOString(),...capacityImpact(before,after)})]);
      completed=true;
    }catch(error){console.error('Labor calculation capacity comparison pending:',error.message);}finally{active.delete(id);if(completed){const timer=setTimeout(()=>{void nextImpact();},250);timer.unref?.();}}
  }
  async function nextImpact(){if(active.size)return;try{const row=await getSql(`SELECT id FROM production_labor_calculations c WHERE json_type(payload,'$.impactContext')='object' AND NOT EXISTS(SELECT 1 FROM production_labor_calculation_impacts i WHERE i.calculation_id=c.id) ORDER BY recorded_at DESC,rowid DESC LIMIT 1`);if(row)await captureImpact(row.id);}catch(error){console.error('Labor calculation capacity queue pending:',error.message);}}
  async function list({itemId,batchId}={}){
    const rows=await allSql(`SELECT c.payload,a.acknowledged_at,a.actor AS acknowledged_by,i.payload AS impact FROM production_labor_calculations c LEFT JOIN production_labor_calculation_acknowledgments a ON a.calculation_id=c.id LEFT JOIN production_labor_calculation_impacts i ON i.calculation_id=c.id ${itemId?'WHERE c.item_id=?':''} ORDER BY c.recorded_at DESC,c.rowid DESC`,itemId?[itemId]:[]);
    return rows.map(row=>{const {impactContext,...value}=JSON.parse(row.payload);return {...value,acknowledgedAt:row.acknowledged_at,acknowledgedBy:row.acknowledged_by,impact:row.impact?JSON.parse(row.impact):null,impactPending:Boolean(impactContext&&!row.impact)};}).filter(row=>!batchId||!row.batchId||row.batchId===batchId);
  }
  async function acknowledge(ids){if(!Array.isArray(ids)||!ids.length||ids.length>2000||ids.some(id=>typeof id!=='string'||id.length>128))throw fail('Select calculation changes to acknowledge.');return withTransaction(async tx=>{for(const id of new Set(ids)){const row=await getSql('SELECT payload FROM production_labor_calculations WHERE id=?',[id],tx);if(!row||!JSON.parse(row.payload).notify)continue;await runSql('INSERT OR IGNORE INTO production_labor_calculation_acknowledgments VALUES (?,?,?)',[id,clock().toISOString(),'Administrator'],tx);}return {acknowledged:true};});}
  async function registerList(query){
    if(observe)await observe();
    const records=await list({itemId:query.itemId?Number(query.itemId):undefined,batchId:query.batchId||undefined});
    const pending=records.filter(row=>row.impactPending).slice(0,2);for(const row of pending)void captureImpact(row.id);
    return {records:query.pending==='true'?records.filter(row=>row.notify&&!row.acknowledgedAt):records,threshold:(await settings()).threshold};
  }
  function register(app){const route=(method,path,handler)=>app[method]('/admin/labor-calculation-history'+path,async(req,res)=>{if(!requireAdmin(req,res))return;res.set('Cache-Control','no-store');try{res.json(await handler(req));}catch(error){if(!error.status)console.error('Labor calculation history:',error.message);res.status(error.status||500).json({message:error.status?error.message:'Labor calculation history is temporarily unavailable.'});}});
    route('get','',req=>registerList(req.query));route('post','/acknowledge',req=>acknowledge(req.body?.ids));route('post','/threshold',async req=>{const threshold=Number(req.body?.threshold);if(!Number.isFinite(threshold)||threshold<1||threshold>1000)throw fail('Enter a significant-change percentage between 1 and 1000.');await runSql('UPDATE production_labor_history_settings SET threshold=? WHERE id=1',[threshold]);return {threshold};});
  }
  const stored=id=>getSql('SELECT payload FROM production_labor_calculations WHERE id=?',[id]).then(row=>row?JSON.parse(row.payload):null);
  return {initialize,settings,markSeeded:()=>runSql('UPDATE production_labor_history_settings SET bootstrap_done=1 WHERE id=1'),record,list,stored,captureImpact,register,acknowledge};
}
module.exports={create,calculation,capacityImpact,compactContext,replaceContext,hash};
