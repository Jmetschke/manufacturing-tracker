const {date,fail,amount,text}=require('./production-requirement-config');

function eligible(row){
  return Boolean(row.ended)&&typeof row.quantity==='number'&&Number.isFinite(row.quantity)&&row.quantity>0&&
    typeof row.durationSeconds==='number'&&Number.isFinite(row.durationSeconds)&&row.durationSeconds>0;
}

function summarize(records,requestedQuantity){
  const observations=records.filter(eligible);
  const seconds=observations.reduce((sum,row)=>sum+row.durationSeconds,0);
  const quantity=observations.reduce((sum,row)=>sum+row.quantity,0);
  const dates=observations.map(row=>row.workDate).filter(value=>{try{return Boolean(date(value));}catch{return false;}}).sort();
  const average=observations.length&&Number.isFinite(seconds)&&Number.isFinite(quantity)&&quantity>0?seconds/quantity:null;
  const estimated=average!=null&&requestedQuantity!=null?average*requestedQuantity:null;
  return {observations:observations.length,excluded:records.length-observations.length,
    recordedQuantity:average==null?null:quantity,recordedSeconds:average==null?null:seconds,
    secondsPerUnit:average,estimatedSeconds:Number.isFinite(estimated)?estimated:null,
    first:dates[0]||null,last:dates.at(-1)||null};
}

function id(value){
  if(value==null||value==='')return null;
  const parsed=Number(value);
  if(!Number.isSafeInteger(parsed)||parsed<1)throw fail('Choose a valid product or task.');
  return parsed;
}

function register(app,{allSql,requireAdmin,location}){
  const route=(path,handler)=>app.get('/admin/historical-labor-calculator'+path,async(req,res)=>{
    if(!requireAdmin(req,res))return;
    res.set('Cache-Control','no-store');
    try{res.json(await handler(req.query));}catch(error){
      res.status(error.status||500).json({message:error.status?error.message:'Historical timing data is temporarily unavailable.'});
    }
  });
  route('/catalog',async()=>{
    const [items,tasks,pairs,employees]=await Promise.all([
      allSql('SELECT id,name FROM items ORDER BY name,id'),
      allSql('SELECT id,name FROM tasks ORDER BY name,id'),
      allSql('SELECT DISTINCT item_id AS itemId,task_id AS taskId FROM time_logs UNION SELECT item_id,task_id FROM item_task_assignments'),
      allSql("SELECT DISTINCT employee AS name FROM time_logs WHERE employee IS NOT NULL AND trim(employee)<>'' ORDER BY employee")
    ]);
    return {location:location||'local',items,tasks,pairs,employees:employees.map(row=>row.name)};
  });
  route('/records',async query=>{
    const itemId=id(query.itemId),taskId=id(query.taskId);
    const from=date(query.from),to=date(query.to),employee=text(query.employee,200);
    if(from&&to&&from>to)throw fail('Choose a valid historical date range.');
    const requested=query.quantity==null||query.quantity===''?null:amount(Number(query.quantity));
    const clauses=[],params=[];
    for(const [value,clause] of [[itemId,'l.item_id=?'],[taskId,'l.task_id=?'],[employee,'l.employee=?'],[from,'l.work_date>=?'],[to,'l.work_date<=?']]){
      if(value!=null&&value!==''){clauses.push(clause);params.push(value);}
    }
    const rows=await allSql(`SELECT l.id,l.item_id AS itemId,l.task_id AS taskId,
      COALESCE(i.name,'Unknown item') AS product,COALESCE(t.name,'Unknown task') AS task,
      l.employee,l.work_date AS workDate,l.quantity,l.duration_seconds AS durationSeconds,
      NULLIF(trim(l.end_time),'') IS NOT NULL AS ended
      FROM time_logs l LEFT JOIN items i ON i.id=l.item_id LEFT JOIN tasks t ON t.id=l.task_id
      ${clauses.length?'WHERE '+clauses.join(' AND '):''} ORDER BY l.work_date DESC,l.id DESC`,params);
    const records=rows.map(row=>({...row,eligible:eligible(row),secondsPerUnit:eligible(row)?row.durationSeconds/row.quantity:null}));
    let summary=null,reviewedBasis=null;
    if(itemId&&taskId){
      summary=summarize(records,requested);
      // Historical records themselves have no unit column. Preserve a previous
      // administrator's reviewed basis as reference evidence only.
      const existing=await allSql(`SELECT payload FROM production_historical_mapping_events
        WHERE location=? AND item_id=? AND task_id=? AND status='mapped' ORDER BY revision DESC LIMIT 1`,[location||'local',itemId,taskId]);
      if(existing.length){
        const evidence=JSON.parse(existing[0].payload);
        if(evidence.timingBasis?.confirmed&&evidence.timingBasis.unit){
          reviewedBasis={unit:evidence.timingBasis.unit,first:evidence.sample?.first||null,last:evidence.sample?.last||null};
        }
      }
    }
    return {records,summary,reviewedBasis};
  });
}
module.exports={register,eligible,summarize};
