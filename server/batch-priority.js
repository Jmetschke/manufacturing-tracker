const { findBatch } = require('./production-identity');
function updateBatchPriority(payload, { batch_id, batchType, batchIndex, item, priority }) {
  if ((!batch_id && (!['hijnx', 'sb'].includes(batchType) || !Number.isInteger(batchIndex) || batchIndex < 0)) || ![1, 2, 3].includes(priority)) {
    throw Object.assign(new Error('Choose priority 1, 2, or 3 for a valid batch.'), { status: 400 });
  }
  const entry = findBatch(payload, { batch_id, batchType, batchIndex, item });
  const { batch } = entry;
  batch.priority = priority;
  return payload;
}
module.exports = { updateBatchPriority };
