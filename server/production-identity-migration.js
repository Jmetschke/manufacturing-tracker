const { createHash, randomUUID } = require('node:crypto');
const { uuid, batches, generatedTasks, resolveParent, taskKey } = require('./production-identity');

function inspect(rows) {
  const ordered = [...rows].sort((a, b) => a.schedule_date.localeCompare(b.schedule_date));
  const checksum = createHash('sha256').update(JSON.stringify(ordered.map(row => [row.schedule_date, row.tasks]))).digest('hex');
  const days = [], issues = [], identities = new Map();
  const counts = { missingBatches: 0, missingTasks: 0, safeBatches: 0, safeTasks: 0 };
  function issue(day, kind, record) {
    issues.push({ date: day.row.schedule_date, kind, record });
  }
  for (const row of ordered) {
    let payload;
    try { payload = JSON.parse(row.tasks); } catch { payload = null; }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
        ['batchHijnx', 'batchSb', 'tasks', 'processingTasks'].some(key => payload[key] != null && !Array.isArray(payload[key]))) {
      if (row.tasks) issue({ row }, 'unsupported_legacy_payload', 'day');
      continue;
    }
    const day = { row, payload, batches: batches(payload), tasks: generatedTasks(payload), blocked: false };
    days.push(day);
    for (const entry of day.batches) {
      const same = day.batches.filter(other => other.type === entry.type && other.name === entry.name);
      if (same.length > 1 && same[0] === entry) issue(day, 'same_product_batches', entry.name);
      recordIdentity(day, entry.batch.batch_id, entry.key, 'missingBatches');
    }
    for (const { field, index, task } of day.tasks) {
      recordIdentity(day, task.batch_task_id, `${field}[${index}]`, 'missingTasks');
    }
  }

  function recordIdentity(day, value, record, counter) {
    if (value == null || value === '') {
      counts[counter]++;
      issue(day, counter === 'missingBatches' ? 'missing_batch_id' : 'missing_task_id', record);
    } else if (!uuid(value)) {
      day.blocked = true;
      issue(day, 'invalid_permanent_id', record);
    } else {
      if (!identities.has(value)) identities.set(value, []);
      identities.get(value).push({ day, record });
    }
  }
  for (const owners of identities.values()) {
    if (owners.length < 2) continue;
    for (const { day, record } of owners) {
      day.blocked = true;
      issue(day, 'duplicate_permanent_id', record);
    }
  }

  for (const day of days) {
    for (const entry of day.tasks) {
      const { task, field, index } = entry;
      const parent = resolveParent(task, day.batches);
      const record = `${field}[${index}]`;
      if (!parent) {
        issue(day, 'unresolved_parent', record);
        if (task.batch_id || task.batch_task_id) day.blocked = true;
        continue;
      }
      if (task.batch_id && task.sourceBatchKey &&
          task.sourceBatchKey !== parent.key &&
          task.sourceBatchKey !== `${parent.key}:${task.sourceTaskOrder}:${task.text}`) {
        issue(day, 'conflicting_parent_link', record);
        day.blocked = true;
        continue;
      }
      if (!task.batch_id && day.batches.some(other => other !== parent && other.type === parent.type && other.name === parent.name)) {
        issue(day, 'ambiguous_positional_parent', record);
        continue;
      }
      if (day.tasks.some(other => other !== entry && resolveParent(other.task, day.batches) === parent &&
          taskKey(other.task) === taskKey(task)) && !task.batch_task_id) {
        issue(day, 'ambiguous_task_occurrence', record);
        continue;
      }
      entry.parent = parent;
    }
  }
  for (const day of days.filter(day => !day.blocked)) {
    counts.safeBatches += day.batches.filter(entry => !entry.batch.batch_id).length;
    counts.safeTasks += day.tasks.filter(entry => entry.parent && (!entry.task.batch_task_id || !entry.task.batch_id)).length;
  }
  return { checksum, counts, issues, days };
}

function review(rows) {
  const { days, ...result } = inspect(rows);
  return result;
}

function prepare(rows, expectedChecksum) {
  const plan = inspect(rows);
  if (plan.checksum !== expectedChecksum) throw new Error('Calendar changed since preview. Review a fresh preview before applying.');
  const updates = [];
  for (const day of plan.days.filter(day => !day.blocked)) {
    let changed = false;
    for (const entry of day.batches) {
      if (entry.batch.batch_id) continue;
      const batch = typeof entry.batch === 'string' ? { item: entry.batch } : entry.batch;
      batch.batch_id = randomUUID();
      day.payload[entry.field][entry.index] = entry.batch = batch;
      changed = true;
    }
    for (const { task, parent } of day.tasks) {
      if (!parent || (task.batch_id && task.batch_task_id)) continue;
      task.batch_id = parent.batch.batch_id;
      task.batch_task_id ||= randomUUID();
      changed = true;
    }
    if (changed) updates.push({ ...day.row, nextTasks: JSON.stringify(day.payload) });
  }
  return updates;
}

module.exports = { review, prepare };
