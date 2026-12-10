const { centralMidnight } = require('./production-labor');

const countFields = ['records', 'ended', 'valid', 'missing_quantity', 'nonpositive_quantity', 'invalid_quantity',
  'invalid_duration', 'awaiting_quantity', 'unfinished', 'test_records', 'threshold', 'flagged', 'reviewed',
  'overlap', 'shared_quantity', 'ambiguous_employee', 'ambiguous_date', 'invalid_interval'];

async function history(allSql, from, to) {
  const valid = 'ended AND duration_valid AND quantity_valid';
  const alert = 'ended AND (COALESCE(duration_seconds, 0) = 0 OR COALESCE(quantity, 0) <= 0 OR exceeds_threshold)';
  const dateClause = [from && 'l.work_date >= ?', to && 'l.work_date <= ?'].filter(Boolean).join(' AND ');
  return allSql(`
    WITH names AS (
      SELECT id AS employee_id, lower(trim(name)) AS name FROM employee_choices
      UNION
      SELECT employee_id, lower(trim(name)) FROM employee_name_aliases
    ), identities AS (
      SELECT name, MIN(employee_id) AS employee_id, COUNT(*) AS matches FROM names GROUP BY name
    ), scoped AS (
      SELECT l.*, i.id AS matched_item, t.id AS matched_task,
        l.end_time IS NOT NULL AS ended,
        CASE WHEN typeof(l.duration_seconds) IN ('integer','real') AND l.duration_seconds > 0 AND l.duration_seconds < 1e999 THEN 1 ELSE 0 END AS duration_valid,
        CASE WHEN typeof(l.quantity) IN ('integer','real') AND l.quantity > 0 AND l.quantity < 1e999 THEN 1 ELSE 0 END AS quantity_valid,
        CASE WHEN t.seconds_per_unit_alert_level > 0 AND l.quantity > 0
          AND l.duration_seconds * 1.0 / l.quantity >= t.seconds_per_unit_alert_level THEN 1 ELSE 0 END AS exceeds_threshold,
        CASE WHEN p.employee_id IS NULL AND a.matches > 1 THEN 1 ELSE 0 END AS ambiguous_employee,
        COALESCE('id:' || p.employee_id, CASE WHEN a.matches = 1 THEN 'id:' || a.employee_id END,
          'name:' || NULLIF(lower(trim(l.employee)), '')) AS employee_key,
        s.batch_id, julianday(l.start_time) AS starts, julianday(l.end_time) AS ends,
        substr(l.work_date, 1, 10) = l.work_date AND date(l.work_date, '+0 days') = l.work_date AS date_valid
      FROM time_logs l
      LEFT JOIN items i ON l.item_id = i.id
      LEFT JOIN tasks t ON l.task_id = t.id
      LEFT JOIN production_task_links p ON p.log_id = l.id
      LEFT JOIN production_labor_sessions s ON s.id = p.session_id
      LEFT JOIN identities a ON a.name = lower(trim(l.employee))
      ${dateClause ? 'WHERE ' + dateClause : ''}
    ), risks AS (
      SELECT *,
        MAX(CASE WHEN starts IS NOT NULL AND (ends > starts OR NOT ended) THEN COALESCE(ends, 1e999) END)
          OVER (PARTITION BY employee_key ORDER BY starts, id ROWS BETWEEN UNBOUNDED PRECEDING AND 1 PRECEDING) AS previous_end,
        MIN(CASE WHEN ${valid} THEN employee_key END) OVER shared AS first_employee,
        MAX(CASE WHEN ${valid} THEN employee_key END) OVER shared AS last_employee
      FROM scoped WINDOW shared AS (PARTITION BY batch_id, item_id, task_id, work_date, quantity)
    )
    SELECT item_id, task_id, matched_item, matched_task,
      COUNT(*) AS records, SUM(ended) AS ended, SUM(CASE WHEN ${valid} THEN 1 ELSE 0 END) AS valid,
      SUM(quantity IS NULL) AS missing_quantity,
      SUM(CASE WHEN typeof(quantity) IN ('integer','real') AND quantity <= 0 THEN 1 ELSE 0 END) AS nonpositive_quantity,
      SUM(CASE WHEN quantity IS NOT NULL AND (typeof(quantity) NOT IN ('integer','real') OR quantity >= 1e999) THEN 1 ELSE 0 END) AS invalid_quantity,
      SUM(1 - duration_valid) AS invalid_duration,
      SUM(ended AND quantity IS NULL) AS awaiting_quantity, SUM(1 - ended) AS unfinished,
      SUM(CASE WHEN date_valid AND work_date < '2026-05-21' THEN 1 ELSE 0 END) AS test_records,
      SUM(ended AND exceeds_threshold AND duration_valid AND quantity_valid) AS threshold,
      SUM(CASE WHEN concern_dismissed_at IS NULL AND (${alert}) THEN 1 ELSE 0 END) AS flagged,
      SUM(concern_dismissed_at IS NOT NULL OR COALESCE(trim(concern_notes), '') <> '') AS reviewed,
      SUM(CASE WHEN employee_key IS NOT NULL AND previous_end > starts AND (ends > starts OR NOT ended) THEN 1 ELSE 0 END) AS overlap,
      SUM(CASE WHEN batch_id IS NOT NULL AND ${valid} AND first_employee <> last_employee THEN 1 ELSE 0 END) AS shared_quantity,
      SUM(ambiguous_employee) AS ambiguous_employee,
      SUM(CASE WHEN date_valid THEN 0 ELSE 1 END) AS ambiguous_date,
      SUM(CASE WHEN starts IS NULL OR (ended AND (ends IS NULL OR ends < starts)) THEN 1 ELSE 0 END) AS invalid_interval,
      SUM(CASE WHEN ${valid} THEN duration_seconds * 1.0 ELSE 0 END) AS seconds,
      SUM(CASE WHEN ${valid} THEN quantity * 1.0 ELSE 0 END) AS quantity,
      MIN(CASE WHEN ${valid} AND date_valid THEN work_date END) AS first,
      MAX(CASE WHEN ${valid} AND date_valid THEN work_date END) AS last
    FROM risks GROUP BY item_id, task_id, matched_item, matched_task
  `, [from, to].filter(Boolean));
}

function summarize(rows, items) {
  const totals = Object.fromEntries(countFields.map(field => [field, 0]));
  let seconds = 0, quantity = 0, first = null, last = null;
  const included = new Set();
  for (const row of rows) {
    for (const field of countFields) totals[field] += row[field] || 0;
    seconds += row.seconds;
    quantity += row.quantity;
    if (row.first && (!first || row.first < first)) first = row.first;
    if (row.last && (!last || row.last > last)) last = row.last;
    if (row.valid && items.has(row.item_id)) included.add(items.get(row.item_id).name);
  }
  const usable = seconds > 0 && quantity > 0 && Number.isFinite(seconds) && Number.isFinite(quantity);
  return { ...totals, seconds, quantity, first, last, products: [...included].sort(),
    secondsPerUnit: usable ? seconds / quantity : null, unitsPerHour: usable ? quantity / seconds * 3600 : null };
}

async function productionActual(allSql, from, to) {
  const bounds = [from && 'started_at >= ?', to && 'started_at < ?'].filter(Boolean);
  const after = to && new Date(Date.parse(to + 'T00:00:00Z') + 86400000).toISOString().slice(0, 10);
  return allSql(`
    SELECT item_id, COUNT(*) AS sessions,
      SUM(CASE WHEN status = 'finished' AND review_status <> 'pending' THEN active_ms ELSE 0 END) AS active_ms,
      SUM(status IN ('running','paused')) AS open,
      SUM(review_status = 'pending') AS pending,
      SUM(batch_id IS NULL) AS unlinked
    FROM production_labor_sessions
    ${bounds.length ? 'WHERE ' + bounds.join(' AND ') : ''}
    GROUP BY item_id`, [from && centralMidnight(from), after && centralMidnight(after)].filter(Boolean));
}

module.exports = { history, summarize, productionActual, countFields };
