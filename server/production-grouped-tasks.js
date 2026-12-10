// Catalog labels shared by assignments, calendar templates, and checklist rules.
const specifications = new Map([
  ["counting (5's)", { operation: 'Counting', groupSize: 5, outputBasis: 'other: group of 5' }],
  ["counting (sb 5's)", { operation: 'Counting', groupSize: 5, outputBasis: 'other: group of 5' }],
  ["bagging (5's)", { operation: 'Bagging', groupSize: 5, outputBasis: 'bag' }],
  ["bagging (10's)", { operation: 'Bagging', groupSize: 10, outputBasis: 'bag' }],
  ["bagging (20's)", { operation: 'Bagging', groupSize: 20, outputBasis: 'bag' }],
  ["bagging (sb 25's)", { operation: 'Bagging', groupSize: 25, outputBasis: 'bag' }]
]);
const labelKey = value => String(value || '').trim().toLowerCase().replace(/[’‘]/g, "'").replace(/\s+/g, ' ');

function groupingSuggestions(tasks) {
  const byLabel = new Map();
  for (const task of tasks) {
    const label = labelKey(task.name);
    if (!specifications.has(label)) continue;
    if (!byLabel.has(label)) byLabel.set(label, []);
    byLabel.get(label).push(task.id);
  }
  return new Map([...byLabel].flatMap(([label, ids]) => ids.length === 1 ? [[ids[0], specifications.get(label)]] : []));
}

function groupingFor(requirement, suggestions) {
  const work = suggestions.get(requirement.taskId), timing = suggestions.get(requirement.timingTaskId);
  if (work && timing && (work.operation !== timing.operation || work.groupSize !== timing.groupSize)) return null;
  if (requirement.taskId && requirement.timingTaskId && (!work || !timing)) return null;
  return timing || work || null;
}

module.exports = { groupingSuggestions, groupingFor };
