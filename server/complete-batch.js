const { findBatch } = require('./production-identity');
const CHECKLIST_KEYS = ['cooking', 'postCookingProcessing', 'packaging', 'sealed', 'counted', 'finalCountEnteredMetrc'];
function completeBatch(payload, { batch_id, batchType, batchIndex, item, completedDate }) {
  const entry = findBatch(payload, { batch_id, batchType, batchIndex, item });
  const { batch } = entry;
  batch.checklist = { ...batch.checklist, ...Object.fromEntries(CHECKLIST_KEYS.map(key => [key, true])) };
  const prefix = `${entry.type}:${entry.index}:`;
  for (const task of [...payload.tasks, ...payload.processingTasks]) {
    if (task && (task.batch_id ? task.batch_id === batch.batch_id :
        typeof task.sourceBatchKey === 'string' && task.sourceBatchKey.startsWith(prefix))) {
      task.completedDates = [...new Set([...(Array.isArray(task.completedDates) ? task.completedDates : []), completedDate])].sort();
    }
  }
  return payload;
}
module.exports = { completeBatch };
