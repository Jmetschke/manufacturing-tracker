const { revision } = require('./calendar-store');
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
function validDate(value) {
  return typeof value === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(value) &&
    Number.isFinite(Date.parse(value)) && new Date(value).toISOString().slice(0, 10) === value;
}
module.exports = async function moveCalendarEvent(input, { database, mirrorDatabase, withTransaction, getSql, runSql,
  readReceipt, writeReceipt, mirrorFailure, onScheduleChange }) {
  const { sourceDate, targetDate, eventId, sourceRevision, targetRevision } = input;
  if (!validDate(sourceDate) || !validDate(targetDate) || (!['batch','production-card'].includes(input.kind) && typeof eventId !== 'string')) throw fail('Choose a valid event and destination date.');
  if (!sourceRevision || !targetRevision) throw fail('Refresh the calendar before moving an event.', 428);
  const saved = await withTransaction(async transaction => {
    const existing = readReceipt && await readReceipt(transaction);
    if (existing) return existing;
    const read = date => getSql('SELECT schedule_date, tasks FROM schedule_days WHERE schedule_date = ?', [date], transaction);
    const source = await read(sourceDate);
    const target = sourceDate === targetDate ? source : await read(targetDate);
    if (revision(source) !== sourceRevision || revision(target) !== targetRevision) throw fail('The calendar changed. Refresh it before moving this event again.', 409);
    const parse = row => {
      if (!row || !row.tasks) return { events: [] };
      const payload = JSON.parse(row.tasks);
      return Array.isArray(payload) ? { events: [], tasks: payload } : payload;
    };
    const sourcePayload = parse(source);
    const targetPayload = sourceDate === targetDate ? sourcePayload : parse(target);
    if(input.kind==="production-card"){
      const identity=require("./production-identity"),owner=identity.findBatch(sourcePayload,{batch_id:input.batch_id});
      if(!Array.isArray(input.workChanges))throw fail('Choose valid production work dates.');
      const expected=new Map(input.workChanges.map(change=>[change.taskId,change]));
      if(expected.size!==input.workChanges.length)throw fail('Conflicting production task dates. Refresh and review the move.',409);
      for(const {task} of identity.generatedTasks(sourcePayload)){
        if(task.batch_id!==input.batch_id)continue;
        const change=expected.get(task.batch_task_id);if(!change)continue;
        if(task.processKey&&owner.batch.checklist?.[task.processKey]||!task.processKey&&task.completedDates?.length)throw fail('Completed work keeps its recorded schedule. Refresh and review unfinished work.',409);
        if(Array.isArray(change.plannedLaborAllocations)){
          if(!Array.isArray(task.plannedLaborAllocations))throw fail('The partial labor allocation changed. Refresh the calendar.',409);
          require('./planned-process-labor').apply(task,change.plannedLaborAllocations);
        }else{task.scheduleDate=change.scheduleDate;task.generatedTaskPlanned=true;
          if(change.workDates)task.workDates=change.workDates;else delete task.workDates;}
        expected.delete(task.batch_task_id);
      }
      if(expected.size)throw fail('A scheduled production task changed. Refresh the calendar and review the move.',409);
      if(input.moveCook)require("./move-calendar-batch")(sourcePayload,targetPayload,{...input,reviewedTaskDates:{}});
    } else if (input.kind === "batch") {
      require("./move-calendar-batch")(sourcePayload, targetPayload, input);
    } else {
      const event = (sourcePayload.events || []).find(event => event.id === eventId);
      if (!event) throw fail('This event no longer exists. Refresh the calendar.', 409);
      const moved = { ...event, date: targetDate };
      if (sourceDate === targetDate) {
        sourcePayload.events = sourcePayload.events.map(value => value.id === eventId ? moved : value);
      } else {
        if ((targetPayload.events || []).some(value => value.id === eventId)) throw fail('This event already exists on the destination day.', 409);
        sourcePayload.events = sourcePayload.events.filter(value => value.id !== eventId);
        targetPayload.events = [...(targetPayload.events || []), moved];
      }
    }
    const rows = sourceDate === targetDate ? [[sourceDate, sourcePayload]] : [[sourceDate, sourcePayload], [targetDate, targetPayload]];
    const result = [];
    for (const [date, payload] of rows) {
      const tasks = JSON.stringify(payload);
      if (tasks.length > 100000) throw fail('The destination calendar day is too large.');
      await runSql(`INSERT INTO schedule_days (schedule_date, tasks, updated_at) VALUES (?, ?, datetime('now'))
        ON CONFLICT(schedule_date) DO UPDATE SET tasks = excluded.tasks, updated_at = excluded.updated_at`, [date, tasks], transaction);
      const updated={ schedule_date: date, tasks, revision: revision({ tasks }) };
      if(onScheduleChange)await onScheduleChange(date===sourceDate?source:target,updated,transaction);
      result.push(updated);
    }
    if (writeReceipt) await writeReceipt(transaction,result);
    return result;
  }, database);
  if (mirrorDatabase) {
    try {
      await withTransaction(async transaction => {
        for (const row of saved) await runSql(`INSERT INTO schedule_days (schedule_date, tasks, updated_at) VALUES (?, ?, datetime('now'))
          ON CONFLICT(schedule_date) DO UPDATE SET tasks = excluded.tasks, updated_at = excluded.updated_at`, [row.schedule_date, row.tasks], transaction);
      }, mirrorDatabase);
    } catch (err) {
      console.error('Could not mirror moved calendar event:', err.message);
      if (mirrorFailure) mirrorFailure();
    }
  }
  return saved;
};
