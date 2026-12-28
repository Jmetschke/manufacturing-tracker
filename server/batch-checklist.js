const { findBatch } = require('./production-identity');
const KEYS = ['cooking', 'postCookingProcessing', 'packaging', 'sealed', 'counted', 'finalCountEnteredMetrc'];
function updateBatchChecklist(payload, { batch_id, batchType, batchIndex, item, key, completed }) {
  if ((!batch_id && (!['hijnx', 'sb'].includes(batchType) || !Number.isInteger(batchIndex) || batchIndex < 0)) ||
      !KEYS.includes(key) || typeof completed !== 'boolean') {
    throw Object.assign(new Error('Choose a valid batch step and completion status.'), { status: 400 });
  }
  const entry = findBatch(payload, { batch_id, batchType, batchIndex, item });
  const { batch } = entry;
  if(batch.legacyProductionHistory?.historical)throw Object.assign(new Error('Legacy production checklists are historical.'),{status:409});
  const archive=require('./legacy-task-archive');
  const linked=require('./production-identity').generatedTasks(payload).filter(({task})=>require('./production-identity').resolveParent(task,require('./production-identity').batches(payload))?.key===entry.key);
  if(!batch.processPlan&&linked.length&&linked.every(({task})=>archive.fullyArchived(task)))throw Object.assign(new Error('Archived legacy assignments are read-only.'),{status:409});
  if(batch.processPlan&&!batch.processPlan.processes.some(row=>row.key===key&&row.applicable))throw Object.assign(new Error('This process is Not Applicable to the batch.'),{status:400});
  batch.checklist = { ...batch.checklist, [key]: completed };
  return payload;
}
module.exports = { updateBatchChecklist, KEYS };
