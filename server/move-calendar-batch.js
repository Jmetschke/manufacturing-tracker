const { findBatch, batches, resolveParent } = require('./production-identity');
// Move a batch and its linked tasks, keeping positional batch keys consistent.
module.exports = function moveBatch(source, target, input) {
  const { sourceDate, targetDate } = input;
  const fail = message => Object.assign(new Error(message), { status: 409 });
  const entries = batches(source);
  const { batch, type: batchType, index: batchIndex, name: item, field } = findBatch(source, input);
  if (batch.batch_id && batches(target).some(entry => entry.batch.batch_id === batch.batch_id) && sourceDate !== targetDate) {
    throw fail('Production batch ID already exists on the destination day.');
  }
  if (sourceDate === targetDate) return;
  const day = new Date(targetDate + 'T00:00:00Z').getUTCDay();
  if ((day === 0 || day === 6) && !input.reviewedOperatingDate) {
    throw Object.assign(new Error('Confirm the weekend operating date before moving this cook.'), { status: 400 });
  }
  const destination = target[field] || [];
  const newIndex = destination.length;
  const offset = Date.parse(targetDate) - Date.parse(sourceDate);
  const rekey = (task, index) => ({ ...task,
    sourceBatchKey: (task.sourceBatchKey || `${batchType}:${batchIndex}:${item}`).replace(/^(hijnx|sb):\d+:/, `${batchType}:${index}:`)
  });
  for (const key of ['tasks', 'processingTasks']) {
    const kept = [], moved = [];
    for (const task of source[key] || []) {
      const match = typeof task.sourceBatchKey === 'string' && task.sourceBatchKey.match(/^(hijnx|sb):(\d+):/);
      const parent = task.batch_id ? resolveParent(task, entries) : null;
      if (task.batch_id ? parent?.type !== batchType : !match || match[1] !== batchType) { kept.push(task); continue; }
      const index = parent ? parent.index : Number(match[2]);
      if (index === batchIndex) {
        const updated = rekey(task, newIndex);
        updated.sourceBatchLabel = `${batchType === 'hijnx' ? 'Hijnx' : 'SB'} batch ${newIndex + 1}: ${batch.item}`;
        const planned = /^\d{4}-\d{2}-\d{2}$/.test(task.scheduleDate || '') ? task.scheduleDate : sourceDate;
        if(Array.isArray(task.plannedLaborAllocations)){
          const selected=input.reviewedTaskDates?.[task.batch_task_id];
          if(selected&&task.scheduleDate){const delta=Date.parse(selected)-Date.parse(task.scheduleDate);require('./planned-process-labor').apply(updated,task.plannedLaborAllocations.map(row=>({...row,date:new Date(Date.parse(row.date)+delta).toISOString().slice(0,10)})));}
          else if(!input.reviewedTaskDates)require('./planned-process-labor').apply(updated,task.plannedLaborAllocations.map(row=>({...row,date:new Date(Date.parse(row.date)+offset).toISOString().slice(0,10)})));
        } else if (task.legacyArchivedDays?.length) {
          updated.scheduleDate=task.scheduleDate;
        } else if (input.reviewedTaskDates) {
          updated.scheduleDate = input.reviewedTaskDates[task.batch_task_id] || planned;
        } else updated.scheduleDate = new Date(Date.parse(planned) + offset).toISOString().slice(0, 10);
        moved.push(updated);
      } else if (index > batchIndex) {
        const updated = rekey(task, index - 1);
        updated.sourceBatchLabel = `${batchType === 'hijnx' ? 'Hijnx' : 'SB'} batch ${index}: ${source[field][index]?.item || ''}`;
        kept.push(updated);
      } else kept.push(task);
    }
    if (Array.isArray(source[key])) source[key] = kept;
    if (moved.length) target[key] = [...(target[key] || []), ...moved];
  }
  source[field].splice(batchIndex, 1);
  target[field] = [...destination, batch];
};
