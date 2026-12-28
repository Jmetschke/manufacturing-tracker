const crypto = require('crypto');

// Revisions describe exact stored content, including changes from other applications.
function revision(row) {
  return row ? crypto.createHash('sha256').update(JSON.stringify(row.tasks)).digest('hex') : 'missing';
}
function conflict() {
  return Object.assign(new Error('This calendar day changed after you opened it. Reload the saved day before editing again.'), { status: 409 });
}
function createCalendarStore({ database, mirrorDatabase, getSql, runSql, onSaved, withTransaction, onCommit, commitReceipt, commitTransition }) {
  const read = date => getSql('SELECT schedule_date, tasks, updated_at FROM schedule_days WHERE schedule_date = ?', [date], database);
  const mirrors = new Map();
  function queueMirror(date, tasks) {
    // Serialize copies of the same day, but never hold the primary save response.
    const pending = (mirrors.get(date) || Promise.resolve()).then(() => runSql(
      `INSERT INTO schedule_days (schedule_date, tasks, updated_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(schedule_date) DO UPDATE SET tasks = excluded.tasks, updated_at = excluded.updated_at`,
      [date, tasks], mirrorDatabase
    )).catch(err => { console.error(`Could not mirror calendar day ${date}:`, err.message); });
    mirrors.set(date, pending);
    pending.then(() => { if (mirrors.get(date) === pending) mirrors.delete(date); });
  }
  async function write(date, tasks, previous, tx=database) {
    const result = previous
      ? await runSql(`UPDATE schedule_days SET tasks = ?, updated_at = datetime('now')
          WHERE schedule_date = ? AND tasks IS ?`, [tasks, date, previous.tasks], tx)
      : await runSql(`INSERT INTO schedule_days (schedule_date, tasks, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(schedule_date) DO NOTHING`, [date, tasks], tx);
    if (!result.changes) throw conflict();
    return { schedule_date: date, tasks, revision: revision({ tasks }) };
  }
  async function commit(date, tasks, previous, context) {
    if (context?.receipt && commitReceipt || context?.transition && commitTransition) {
      const saved = await withTransaction(async tx=>{
        const row = await write(date,tasks,previous,tx);
        if(context.receipt)await commitReceipt(context.receipt,row,tx);
        if(context.transition)await commitTransition(context.transition,row,tx);
        if (!mirrorDatabase) await onCommit?.(previous,row,context,tx);
        return row;
      },database);
      if (mirrorDatabase) {
        queueMirror(date,tasks);
        if(context.transition&&onSaved)try{await onSaved(previous,saved,context);}catch(error){console.error('Transition checklist observation pending:',error.message);saved.checklistEvidencePending=true;}
      }
      return saved;
    }
    if(withTransaction && onCommit && !mirrorDatabase) return withTransaction(async tx=>{
      const saved=await write(date,tasks,previous,tx);
      await onCommit(previous,saved,context,tx);
      return saved;
    },database);
    const saved=await write(date,tasks,previous);
    if (mirrorDatabase) queueMirror(date, tasks);
    if (onSaved) {
      try { await onSaved(previous,saved,context); }
      catch (error) {
        console.error('Calendar saved but checklist evidence could not be recorded:',error.message);
        saved.checklistEvidencePending = true;
      }
    }
    return saved;
  }
  async function save(date, expectedRevision, transform, context) {
    if (typeof expectedRevision !== 'string' || !expectedRevision) {
      throw Object.assign(new Error('Refresh the app before saving this calendar day.'), { status: 428 });
    }
    const previous = await read(date);
    if (revision(previous) !== expectedRevision) throw conflict();
    return commit(date, await transform(previous), previous, context);
  }
  async function update(date, transform) {
    for (let attempt = 0; attempt < 3; attempt++) {
      const previous = await read(date);
      const tasks = await transform(previous);
      try { return await commit(date, tasks, previous); }
      catch (err) { if (err.status !== 409 || attempt === 2) throw err; }
    }
  }
  // All cutoff markers and their immutable audit receipt share the authoritative transaction.
  async function archiveMany(prepare){
    const result=await withTransaction(async tx=>{
      const prepared=await prepare(tx),saved=[];
      for(const row of prepared.rows){
        const current=await write(row.previous.schedule_date,row.tasks,row.previous,tx);
        if(!mirrorDatabase)await onCommit?.(row.previous,current,{legacyArchive:true},tx);
        saved.push(current);
      }
      return {saved,result:prepared.result};
    },database);
    if(mirrorDatabase)for(const row of result.saved)queueMirror(row.schedule_date,row.tasks);
    return result.result;
  }
  return { read, save, update, archiveMany };
}
module.exports = { createCalendarStore, revision };
