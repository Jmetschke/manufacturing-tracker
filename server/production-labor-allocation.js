const { createHash } = require('node:crypto');
const { fail } = require('./production-requirement-config');
const { uuid } = require('./production-identity');
const hash = value=>createHash('sha256').update(JSON.stringify(value)).digest('hex');
const eligible = row=>row.status==='finished'&&row.review_status!=='pending'&&Number.isSafeInteger(row.active_ms)&&row.active_ms>0;

async function initialize(runSql) {
  await runSql(`CREATE TABLE IF NOT EXISTS production_labor_allocation_events (
    request_id TEXT PRIMARY KEY,batch_id TEXT NOT NULL,revision INTEGER NOT NULL,recorded_at TEXT NOT NULL,
    payload TEXT NOT NULL,UNIQUE(batch_id,revision))`);
  for(const action of ['UPDATE','DELETE']) await runSql(`CREATE TRIGGER IF NOT EXISTS production_labor_allocations_no_${action.toLowerCase()}
    BEFORE ${action} ON production_labor_allocation_events BEGIN SELECT RAISE(ABORT,'Allocation history is immutable'); END`);
  await runSql(`CREATE VIEW IF NOT EXISTS production_labor_assigned_sources AS
    SELECT e.batch_id,json_extract(j.value,'$.id') AS session_id
    FROM production_labor_allocation_events e,json_each(e.payload,'$.sources') j
    WHERE e.revision=(SELECT MAX(revision) FROM production_labor_allocation_events WHERE batch_id=e.batch_id)`);
  await runSql(`CREATE VIEW IF NOT EXISTS production_labor_effective_sessions AS
    SELECT s.id,s.employee_id,s.employee_name,s.item_id,s.item_name,COALESCE(s.batch_id,a.batch_id) AS batch_id,
    s.batch_snapshot,s.phase,s.started_at,s.finished_at,s.paused_at,s.active_ms,s.paused_ms,s.status,s.source,
    s.revision,s.created_at,s.updated_at,s.notes,s.review_status
    FROM production_labor_sessions s LEFT JOIN production_labor_assigned_sources a ON a.session_id=s.id AND s.batch_id IS NULL`);
}

function create({allSql,runSql,withTransaction,labor,evidence,clock}) {
  async function model(detail,tx,selection) {
    const {batch}=detail;
    if(!uuid(batch.id)||!batch.itemId&&!batch.processPlan)return null;
    const history=await allSql('SELECT * FROM production_labor_allocation_events WHERE batch_id=? ORDER BY revision DESC',[batch.id],tx);
    const saved=history[0]?JSON.parse(history[0].payload):{sources:[],allocations:[]};
    const allRows=await allSql(`SELECT s.*,a.batch_id AS assigned_batch FROM production_labor_sessions s
      LEFT JOIN production_labor_assigned_sources a ON a.session_id=s.id
      WHERE s.batch_id=? OR (s.batch_id IS NULL AND s.item_id=? AND (a.batch_id IS NULL OR a.batch_id=?)) ORDER BY s.id`,[batch.id,batch.itemId??null,batch.id],tx);
    const cutoff=batch.processPlan?.transition?.bulk?(batch.processPlan.transition.legacyCutoff||batch.processPlan.transition.recordedAt):null;
    const rows=cutoff?allRows.filter(row=>row.started_at>=cutoff):allRows;
    const selected=new Set(selection??saved.sources.filter(source=>rows.some(row=>row.id===source.id)).map(row=>row.id));
    const candidates=rows.filter(row=>!row.batch_id&&eligible(row));
    if(selection&&[...selected].some(id=>!candidates.some(row=>row.id===id)))throw fail('Choose available finished product labor records for this batch.',409);
    const sessions=rows.filter(row=>row.batch_id===batch.id||selected.has(row.id));
    const tasks=batch.requirements.filter(row=>!['cancelled','closed','not_applicable'].includes(row.status)&&!row.id.startsWith('generated:'));
    const direct=new Map(tasks.map(row=>[row.id,0]));
    const sourceBalances=new Map();
    const links=sessions.length?await evidence.reviewedBatchAttributions(batch.id,tx,true):[];
    let unreliable=false;
    for(const session of sessions){
      if(!eligible(session)){unreliable=true;continue;}
      const overlap=await allSql(`SELECT id FROM production_labor_sessions WHERE employee_id=? AND id<>? AND started_at<?
        AND (finished_at IS NULL OR finished_at>?) LIMIT 1`,[session.employee_id,session.id,session.finished_at,session.started_at],tx);
      if(overlap.length){unreliable=true;continue;}
      let used=0;
      const linked=links.flatMap(link=>link.allocations||[]).filter(row=>row.id===session.id||row.session_id===session.id);
      if(linked.length){
        // Reviewed task intervals are subsets of the employee session. Never also count its phase.
        const intervals=linked.flatMap(row=>row.intervals||[]).sort((a,b)=>a[0].localeCompare(b[0]));
        if(intervals.some((row,i)=>i&&row[0]<intervals[i-1][1])){unreliable=true;continue;}
        for(const row of linked){
          const task=tasks.find(task=>row.batch_task_id&&(task.processTaskId===row.batch_task_id||task.generated?.taskId===row.batch_task_id||task.review?.outputLink?.taskId===row.batch_task_id));
          if(task){direct.set(task.id,direct.get(task.id)+row.active_ms);used+=row.active_ms;}
        }
      }else{
        const phases=await labor.sessionPhaseActual(session,tx);
        for(const [phase,ms] of Object.entries(phases)){
          const matching=tasks.filter(task=>task.phase?.toLowerCase()===phase);
          if(matching.length===1&&ms>0){direct.set(matching[0].id,direct.get(matching[0].id)+ms);used+=ms;}
        }
      }
      if(used>session.active_ms)throw fail('Direct labor attribution exceeds the recorded session. Review its timing evidence.',409);
      sourceBalances.set(session.id,session.active_ms-used);
    }
    const original=rows.map(row=>[row.id,row.revision,row.active_ms,row.status,row.review_status,row.batch_id,row.assigned_batch]);
    const token=hash([batch.id,tasks.map(row=>[row.id,row.measurementScope]),history[0]?.request_id,original,[...direct], [...sourceBalances]]);
    const allocated=new Map(tasks.map(row=>[row.id,0]));
    const balances=new Map(sourceBalances);
    let stale=Boolean(saved.directFingerprint&&saved.directFingerprint!==hash([...direct]))||saved.sources.some(source=>!sessions.some(row=>row.id===source.id&&row.revision===source.revision));
    for(const entry of saved.allocations){
      const source=sessions.find(row=>row.id===entry.sessionId);
      const task=tasks.find(row=>row.id===entry.taskId&&row.measurementScope===entry.scope);
      if(!source||source.revision!==entry.sourceRevision||!task||entry.ms>(balances.get(source.id)??-1)){stale=true;continue;}
      balances.set(source.id,balances.get(source.id)-entry.ms);
      allocated.set(task.id,allocated.get(task.id)+entry.ms);
    }
    const candidateRows=[];
    for(const row of candidates){
      let available=sourceBalances.get(row.id);
      if(available==null){
        const phases=await labor.sessionPhaseActual(row,tx);
        available=row.active_ms-Object.entries(phases).reduce((total,[phase,ms])=>total+(tasks.filter(task=>task.phase?.toLowerCase()===phase).length===1?ms:0),0);
      }
      candidateRows.push({id:row.id,employee:row.employee_name,date:row.started_at,ms:row.active_ms,poolMs:Math.max(0,available)});
    }
    const sum=values=>[...values].reduce((a,b)=>a+b,0);
    const directMs=sum(direct.values()),poolMs=sum(sourceBalances.values()),allocatedMs=sum(allocated.values());
    const receipts=new Map();for(const receipt of detail.checklistConfirmations||[])for(const entry of receipt.laborEntries||[])receipts.set(entry.id,entry);
    const effective=await allSql('SELECT * FROM production_labor_effective_sessions WHERE batch_id=? ORDER BY id',[batch.id],tx);
    const sessionFingerprint=hash(effective);
    return {token,revision:history[0]?.revision||0,recordedMs:directMs+poolMs,directMs,poolMs,allocatedMs,
      remainingMs:poolMs-allocatedMs,unreliable,stale,selected:[...selected],
      candidates:candidateRows,
      rows:tasks.map(task=>{const reviewed=receipts.get(task.id),recorded=direct.get(task.id)+allocated.get(task.id);
        const valid=reviewed?.scope===task.measurementScope&&reviewed?.sessionFingerprint===sessionFingerprint&&Number.isFinite(reviewed?.seconds)&&reviewed.seconds*1000>=recorded;
        return {id:task.id,name:task.name,scope:task.measurementScope,directMs:direct.get(task.id),allocatedMs:allocated.get(task.id),reviewedTotalMs:valid?reviewed.seconds*1000:null,
          manualAdditionalMs:valid&&poolMs===allocatedMs&&!stale&&!unreliable?reviewed.seconds*1000-recorded:null};}),
      sources: sessions.map(row=>({id:row.id,revision:row.revision})),sourceBalances:[...sourceBalances],
      history:history.map(row=>({revision:row.revision,recordedAt:row.recorded_at,...JSON.parse(row.payload)}))};
  }
  async function save(detail,body){
    if(!uuid(body.requestId)||!Array.isArray(body.sources)||!Array.isArray(body.entries)||typeof body.reason!=='string'||!body.reason.trim()||body.reason.length>1000)throw fail('Enter a review reason and select labor allocations.');
    if(new Set(body.sources).size!==body.sources.length)throw fail('Choose each source once.');
    return withTransaction(async tx=>{
      const previous=await allSql('SELECT * FROM production_labor_allocation_events WHERE request_id=?',[body.requestId],tx);
      if(previous.length){if(previous[0].batch_id!==detail.batch.id||JSON.parse(previous[0].payload).requestHash!==hash(body))throw fail('Request ID already used.',409);return;}
      const current=await model(detail,tx);
      if(!current||current.token!==body.token)throw fail('Labor evidence changed. Reload before allocating.',409);
      const next=await model(detail,tx,body.sources);
      if(next.unreliable)throw fail('Resolve overlapping, unfinished or pending employee labor before allocating.',409);
      const available=new Map(next.sourceBalances), allocations=[],seen=new Set();
      for(const entry of body.entries){
        const task=next.rows.find(row=>row.id===entry.id);
        if(!task||seen.has(entry.id)||!Number.isSafeInteger(entry.ms)||entry.ms<0)throw fail('Enter valid distinct task allocations.');
        seen.add(entry.id);
        let left=entry.ms;
        for(const [sessionId,remaining] of available){
          const ms=Math.min(left,remaining);if(!ms)continue;
          allocations.push({sessionId,sourceRevision:next.sources.find(row=>row.id===sessionId).revision,taskId:task.id,scope:task.scope,ms});
          available.set(sessionId,remaining-ms);left-=ms;
        }
        if(left)throw fail('Allocated labor exceeds available recorded labor.');
      }
      const payload={requestHash:hash(body),reason:body.reason.trim(),reviewer:'Administrator',directFingerprint:hash(next.rows.map(row=>[row.id,row.directMs])),sources:next.sources.filter(row=>body.sources.includes(row.id)),allocations};
      await runSql('INSERT INTO production_labor_allocation_events VALUES (?,?,?,?,?)',[body.requestId,detail.batch.id,current.revision+1,clock().toISOString(),JSON.stringify(payload)],tx);
    });
  }
  return {model,save};
}
module.exports={initialize,create};
