const { findBatch } = require('./production-identity');
function updateBatchMetrc(payload, { batch_id, batchType, batchIndex, item, metrc_number }) {
  if ((!batch_id && (!['hijnx', 'sb'].includes(batchType) || !Number.isInteger(batchIndex) || batchIndex < 0)) ||
      typeof metrc_number !== 'string' || metrc_number.trim().length > 100) {
    throw Object.assign(new Error('Enter a Metrc # of 100 characters or fewer for a valid batch.'), { status: 400 });
  }
  const entry = findBatch(payload, { batch_id, batchType, batchIndex, item });
  const { batch } = entry;
  batch.metrc_number = metrc_number.trim();
  return payload;
}
module.exports = { updateBatchMetrc };
