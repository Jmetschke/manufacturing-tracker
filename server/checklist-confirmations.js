// The authoritative receipt is immutable completion evidence. Delivery metadata is
// separate from its payload and has no effect on the operational checklist.
module.exports = function checklistConfirmations({primary,calendar,location,runSql,getSql,allSql,withTransaction}) {
  const split=primary!==calendar;
  const schema=`CREATE TABLE IF NOT EXISTS production_checklist_receipts (
    location TEXT NOT NULL, operation_id TEXT NOT NULL, batch_id TEXT NOT NULL,
    recorded_at TEXT NOT NULL, payload TEXT NOT NULL, synchronized INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0, PRIMARY KEY(location,operation_id))`;
  async function initialize() {
    for(const db of new Set([primary,calendar])) {
      await runSql(schema,[],db);
      await runSql('CREATE INDEX IF NOT EXISTS checklist_receipts_pending ON production_checklist_receipts(location,synchronized,recorded_at)',[],db);
      await runSql('CREATE INDEX IF NOT EXISTS checklist_receipts_batch ON production_checklist_receipts(location,batch_id,recorded_at)',[],db);
    }
  }
  const insert=(record,synchronized,tx)=>runSql(`INSERT INTO production_checklist_receipts
    (location,operation_id,batch_id,recorded_at,payload,synchronized) VALUES (?,?,?,?,?,?)
    ON CONFLICT(location,operation_id) DO NOTHING`,
  [location,record.operationId,record.batchId,record.recordedAt,JSON.stringify(record),Number(synchronized)],tx);
  async function observe(record,tx) {
    for(const task of record.tasks) if(task.changedChecklist) {
      await runSql(`INSERT INTO production_checklist_observations
        (batch_id,step,checked,calendar_revision,recorded_at,employee_id) VALUES (?,?,?,?,?,?)`,
      [record.batchId,task.checklistKey,Number(task.completed!==false),record.calendarRevision,record.recordedAt,record.employeeId],tx);
    }
  }
  async function commit(receipt,saved,tx) {
    const record={...receipt,location,calendarRevision:saved.revision};
    if(!(await insert(record,!split,tx)).changes) {
      throw Object.assign(Error('This checklist request has already been used.'),{status:409});
    }
    if(!split) await observe(record,tx);
  }
  async function get(operationId) {
    const row=await getSql('SELECT payload FROM production_checklist_receipts WHERE location=? AND operation_id=?',
      [location,operationId],calendar);
    return row ? JSON.parse(row.payload) : null;
  }
  async function history(batchId) {
    const rows=await allSql(`SELECT payload FROM production_checklist_receipts WHERE location=?
      ${batchId?'AND batch_id=?':''} ORDER BY recorded_at, rowid`,batchId?[location,batchId]:[location],calendar);
    return rows.map(row=>JSON.parse(row.payload));
  }
  let running;
  async function retry() {
    if(!split) return;
    const rows=await allSql(`SELECT payload FROM production_checklist_receipts WHERE location=? AND synchronized=0
      ORDER BY recorded_at,rowid LIMIT 50`,[location],calendar);
    for(const row of rows) {
      const record=JSON.parse(row.payload);
      try {
        await withTransaction(async tx=>{
          if((await insert(record,true,tx)).changes) await observe(record,tx);
        },primary);
        await runSql('UPDATE production_checklist_receipts SET synchronized=1 WHERE location=? AND operation_id=?',
          [location,record.operationId],calendar);
      } catch(error) {
        await runSql('UPDATE production_checklist_receipts SET attempts=attempts+1 WHERE location=? AND operation_id=? AND synchronized=0',
          [location,record.operationId],calendar);
        throw error;
      }
    }
  }
  function flush() {
    if(!running) running=retry().finally(()=>{running=null;});
    return running;
  }
  async function status() {
    return getSql(`SELECT COUNT(*) AS pending,COUNT(CASE WHEN attempts>0 THEN 1 END) AS failed,
      MIN(recorded_at) AS oldest FROM production_checklist_receipts WHERE location=? AND synchronized=0`,[location],calendar);
  }
  return {initialize,commit,get,history,flush,status};
};
