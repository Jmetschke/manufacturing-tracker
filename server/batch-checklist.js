const { findBatch } = require('./production-identity');
const KEYS = ['cooking', 'postCookingProcessing', 'packaging', 'sealed', 'counted', 'finalCountEnteredMetrc'];
function updateBatchChecklist(payload, { batch_id, batchType, batchIndex, item, key, completed }) {
  if ((!batch_id && (!['hijnx', 'sb'].includes(batchType) || !Number.isInteger(batchIndex) || batchIndex < 0)) ||
      !KEYS.includes(key) || typeof completed !== 'boolean') {
    throw Object.assign(new Error('Choose a valid batch step and completion status.'), { status: 400 });
  }
  const entry = findBatch(payload, { batch_id, batchType, batchIndex, item });
  const { batch } = entry;
  batch.checklist = { ...batch.checklist, [key]: completed };
  return payload;
}
module.exports = { updateBatchChecklist, KEYS };
