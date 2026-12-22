const { randomUUID, createHash } = require('node:crypto');
const { uuid } = require('./production-identity');
const { centralDay, centralMidnight, nextDay } = require('./production-labor');
const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
const utc = value => new Date(value.includes('T') ? value : value.replace(' ', 'T') + 'Z').toISOString();
const elapsed = (a, b) => Math.max(0, Date.parse(b) - Date.parse(a));
const max = (a, b) => a > b ? a : b;
const min = (a, b) => a < b ? a : b;
const text = (value, limit) => {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > limit) throw fail('Text exceeds the allowed length.');
  return value.trim();
};
function dateStamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value) ||
      !Number.isFinite(Date.parse(value)) || utc(value) !== value) throw fail('Enter an ISO UTC effective timestamp.');
  return value;
}
const acceptedBases = ['piece', 'retail unit', 'package', 'multipack', 'bag', 'case', 'g', 'kg', 'oz', 'lb', 'batch'];
const allowedPhases = ['cooking', 'processing', 'packaging', 'other'];

module.exports = function productionEvidence({ runSql, allSql, getSql, withTransaction, labor, clock = () => new Date() }) {
  async function initialize() {
    await runSql(`CREATE TABLE IF NOT EXISTS production_output_events (
      id TEXT PRIMARY KEY, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
      batch_id TEXT NOT NULL, batch_task_id TEXT, item_id INTEGER NOT NULL, batch_snapshot TEXT NOT NULL,
      kind TEXT NOT NULL CHECK(kind IN ('accepted','rejected','plan')), phase TEXT, quantity REAL NOT NULL CHECK(quantity >= 0),
      basis TEXT NOT NULL, effective_at TEXT NOT NULL, recorded_at TEXT NOT NULL, actor TEXT NOT NULL,
      notes TEXT NOT NULL, reason TEXT, supersedes_id TEXT UNIQUE REFERENCES production_output_events(id), revision INTEGER NOT NULL DEFAULT 1
    )`);
    await runSql('CREATE INDEX IF NOT EXISTS production_output_batch ON production_output_events(batch_id, recorded_at)');
    await runSql(`CREATE TABLE IF NOT EXISTS production_task_links (
      log_id INTEGER PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employee_choices(id),
      session_id TEXT NOT NULL REFERENCES production_labor_sessions(id), linked_at TEXT NOT NULL,
      request_id TEXT UNIQUE, request_hash TEXT
    )`);
    await runSql('CREATE INDEX IF NOT EXISTS production_task_link_employee ON production_task_links(employee_id)');
    await runSql(`CREATE TABLE IF NOT EXISTS production_task_link_reviews (
      id TEXT PRIMARY KEY, log_id INTEGER NOT NULL REFERENCES production_task_links(log_id),
      request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL, snapshot TEXT NOT NULL,
      decision TEXT NOT NULL CHECK(decision IN ('confirm','exclude')), allocations TEXT NOT NULL,
      recorded_at TEXT NOT NULL, actor TEXT NOT NULL, reason TEXT NOT NULL
    )`);
    await runSql('CREATE INDEX IF NOT EXISTS production_task_review_log ON production_task_link_reviews(log_id)');
  }

  async function batchById(id, tx) {
    if (!uuid(id)) throw fail('Choose a permanent production batch.');
    return (await labor.choices(tx, id)).batches[0] || null;
  }
  function quantity(value, allowZero) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value > 1e12 ||
        (allowZero ? value < 0 : value <= 0)) throw fail('Enter a valid quantity.');
    return value;
  }
  function basisName(value) {
    const basis = text(value, 60).toLowerCase();
    if (!acceptedBases.includes(basis) && !/^other: [a-z0-9][a-z0-9 /._-]*$/.test(basis)) throw fail('Choose a measurement basis.');
    return basis;
  }
  async function progressOutput(ids) {
    const result=new Map();
    for(let offset=0;offset<ids.length;offset+=200) {
      const chunk=ids.slice(offset,offset+200);
      const rows=await allSql(`SELECT p.batch_id,p.batch_task_id,p.phase,p.basis,MAX(p.recorded_at) AS recorded_at,
        SUM(CASE WHEN p.kind='accepted' THEN p.quantity ELSE 0 END) AS accepted,
        SUM(CASE WHEN p.kind='rejected' THEN p.quantity ELSE 0 END) AS rejected,
        COUNT(*)-COUNT(DISTINCT p.kind || ':' || p.quantity || ':' || substr(p.effective_at,1,10)) AS possibleDuplicates
        FROM production_output_events p WHERE p.batch_id IN (${chunk.map(()=>'?').join(',')}) AND p.kind IN ('accepted','rejected')
        AND NOT EXISTS (SELECT 1 FROM production_output_events r WHERE r.supersedes_id=p.id)
        GROUP BY p.batch_id,p.batch_task_id,p.phase,p.basis`,chunk);
      for(const row of rows) {
        if(!result.has(row.batch_id))result.set(row.batch_id,{groups:[]});
        result.get(row.batch_id).groups.push(row);
      }
    }
    return result;
  }
  async function output(id) {
    const batch = await batchById(id);
    const history = await allSql('SELECT * FROM production_output_events WHERE batch_id = ? ORDER BY rowid DESC', [id]);
    if (!batch && !history.length) throw fail('Production batch not found.', 404);
    const superseded = new Set(history.map(row => row.supersedes_id).filter(Boolean));
    const current = history.filter(row => !superseded.has(row.id));
    const target = current.find(row => row.kind === 'plan');
    const planned = batch && batch.units !== '' && Number.isFinite(Number(batch.units)) ? Number(batch.units) : null;
    const confirmed = target && planned > 0 && target.quantity === planned;
    const groups = new Map(), counts = new Map();
    for (const row of current.filter(row => row.kind !== 'plan' && row.quantity > 0)) {
      const key = JSON.stringify([row.batch_task_id, row.phase, row.basis]);
      const group = groups.get(key) || { batch_task_id: row.batch_task_id, phase: row.phase, basis: row.basis, accepted: 0, rejected: 0 };
      group[row.kind] += row.quantity;
      groups.set(key, group);
      const duplicate = JSON.stringify([key, row.kind, row.quantity, row.effective_at.slice(0, 10)]);
      counts.set(duplicate, (counts.get(duplicate) || 0) + 1);
    }
    // Only batch-level output explicitly recorded against the batch target can reduce it.
    const compatible = [...groups.values()].find(group => !group.batch_task_id && !group.phase && group.basis === target?.basis);
    const remaining = confirmed ? Math.max(0, planned - (compatible?.accepted || 0)) : null;
    const warnings = [];
    if (planned == null || planned <= 0) warnings.push('No planned batch quantity is available.');
    else if (!confirmed) warnings.push(target ? 'Planned quantity changed. Confirm its basis again.' : 'Planned quantity basis is unresolved.');
    if ([...groups.values()].some(group => !group.batch_task_id && !group.phase && confirmed && group.basis !== target.basis)) {
      warnings.push('Output in a different basis is reported separately and is not used against the batch target.');
    }
    if ([...counts.values()].some(count => count > 1)) warnings.push('Repeated output entries with the same quantity and basis may need review.');
    if (batch?.status === 'Completed' && remaining > 0) warnings.push('The checklist is complete while recorded batch output remains below target.');
    if (batch && batch.status !== 'Completed' && remaining === 0) warnings.push('Recorded output reached the target while the checklist remains open.');
    return { batch: batch || JSON.parse(history[0].batch_snapshot), available: Boolean(batch), planned, basis: confirmed ? target.basis : null,
      remaining, groups: [...groups.values()], history, warnings };
  }

  async function recordOutput(id, body, admin = false) {
    if (!uuid(id) || !uuid(body.request_id)) throw fail('A valid batch and request ID are required.');
    const digest = hash([id, admin, body]);
    return withTransaction(async tx => {
      const replay = await getSql('SELECT id,request_hash FROM production_output_events WHERE request_id = ?', [body.request_id], tx);
      if (replay) {
        if (replay.request_hash !== digest) throw fail('This request ID was already used for different data.', 409);
        return { id: replay.id };
      }
      const now = clock().toISOString();
      const batch = await batchById(id, tx);
      let parent;
      if (body.supersedes_id) {
        if (!admin || !uuid(body.supersedes_id)) throw fail('Only administrators can correct output.', 403);
        parent = await getSql(`SELECT * FROM production_output_events o WHERE id = ? AND batch_id = ?
          AND NOT EXISTS (SELECT 1 FROM production_output_events n WHERE n.supersedes_id = o.id)`, [body.supersedes_id, id], tx);
        if (!parent || parent.revision !== body.revision || parent.kind === 'plan') throw fail('This output was already corrected. Reload its history.', 409);
      }
      const effective = body.effective_at ? dateStamp(body.effective_at) : parent?.effective_at || now;
      if (effective > now) throw fail('Effective time cannot be in the future.');
      if (!batch && !parent) throw fail('Production batch is unavailable.', 404);
      const kind = parent?.kind || body.kind;
      if (!['accepted', 'rejected', 'plan'].includes(kind)) throw fail('Choose accepted or rejected output.');
      let basis = basisName(body.basis);
      let amount, taskId, phase, reason, actor;
      if (kind === 'plan') {
        if (!admin) throw fail('An administrator must confirm the planned quantity basis.', 403);
        reason = text(body.reason, 1000);
        amount = quantity(Number(batch.units), false);
        if (body.planned !== amount) throw fail('Planned quantity changed. Reload before confirming.', 409);
        parent = await getSql(`SELECT * FROM production_output_events o WHERE batch_id = ? AND kind = 'plan'
          AND NOT EXISTS (SELECT 1 FROM production_output_events n WHERE n.supersedes_id = o.id)`, [id], tx);
        if ((parent?.id || null) !== (body.previous_plan || null)) throw fail('Planned basis changed. Reload before confirming.', 409);
      } else {
        amount = quantity(body.quantity, Boolean(parent));
        taskId = parent ? parent.batch_task_id : body.batch_task_id || null;
        phase = parent ? parent.phase : body.phase || null;
        if (taskId && !parent && batch.tasks.filter(task => task.id === taskId).length !== 1) throw fail('This task does not belong to the batch.');
        if (phase && !allowedPhases.includes(phase)) throw fail('Choose a valid phase.');
        if (taskId && phase && !parent) throw fail('Choose either a task or a phase.');
        if (parent) reason = text(body.reason, 1000);
      }
      if ((parent || kind === 'plan') && !reason) throw fail('Enter a correction or confirmation reason.');
      if (admin) actor = 'admin';
      else {
        const employee = await getSql('SELECT id,name FROM employee_choices WHERE id = ? AND active = 1', [Number(body.employee_id)], tx);
        if (!employee) throw fail('Select an active employee recording the output.');
        actor = `employee:${employee.id} · ${employee.name}`;
      }
      const newId = randomUUID();
      await runSql(`INSERT INTO production_output_events
        (id,request_id,request_hash,batch_id,batch_task_id,item_id,batch_snapshot,kind,phase,quantity,basis,effective_at,recorded_at,actor,notes,reason,supersedes_id,revision)
        VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`, [
        newId, body.request_id, digest, id, taskId || null, parent?.item_id ?? batch.item_id,
        parent?.batch_snapshot ?? JSON.stringify(batch), kind, phase || null, amount, basis, effective, now, actor,
        text(body.notes, 2000), reason || null, parent?.id || null, (parent?.revision || 0) + 1
      ], tx);
      return { id: newId };
    });
  }

  async function startDetailed({ item_id, task_id, employee, work_date, dispensaryName, production_session_id, production_request_id }) {
    if (!uuid(production_session_id) || !uuid(production_request_id)) throw fail('Select an active production session.');
    return withTransaction(async tx => {
      const digest = hash([item_id, task_id, employee, work_date, dispensaryName, production_session_id]);
      const previous = await getSql(`SELECT p.request_hash, l.id AS log_id,l.start_time,strftime('%s',l.start_time) AS start_epoch
        FROM production_task_links p LEFT JOIN time_logs l ON l.id = p.log_id WHERE p.request_id = ?`, [production_request_id], tx);
      if (previous) {
        if (previous.request_hash !== digest || !previous.log_id) throw fail('This linked timer request cannot be reused.', 409);
        const { request_hash, ...log } = previous;
        return log;
      }
      const session = await getSql(`SELECT s.id,s.employee_id,s.status,e.name FROM production_labor_sessions s
        JOIN employee_choices e ON e.id = s.employee_id WHERE s.id = ? AND s.status IN ('running','paused')`, [production_session_id], tx);
      if (!session || session.name !== employee) throw fail('The production session changed. Refresh the employee selection before linking.', 409);
      const inserted = await runSql(`INSERT INTO time_logs (item_id,task_id,employee,work_date,start_time,paused_seconds,dispensary_name)
        VALUES(?,?,?,?,datetime('now'),0,?)`, [item_id || null, task_id || null, employee, work_date, dispensaryName || null], tx);
      const log = await getSql("SELECT id AS log_id,start_time,strftime('%s',start_time) AS start_epoch FROM time_logs WHERE id = ?", [inserted.lastID], tx);
      await runSql('INSERT INTO production_task_links VALUES (?,?,?,?,?,?)',
        [log.log_id, session.employee_id, session.id, clock().toISOString(), production_request_id, digest], tx);
      return log;
    });
  }

  const logSelect = `SELECT p.log_id,p.employee_id,p.session_id,p.linked_at, l.employee,l.item_id,l.task_id,l.start_time,l.end_time,l.duration_seconds,l.paused_seconds,l.quantity,l.work_date,
    t.name AS task_name, i.name AS item_name FROM production_task_links p JOIN time_logs l ON l.id = p.log_id
    LEFT JOIN tasks t ON t.id = l.task_id LEFT JOIN items i ON i.id = l.item_id`;
  async function inspectLink(log, tx) {
    const reviews = await allSql('SELECT * FROM production_task_link_reviews WHERE log_id = ? ORDER BY rowid DESC', [log.log_id], tx);
    const from = log.start_time && utc(log.start_time);
    const to = log.end_time && utc(log.end_time);
    if (!from || !to || log.quantity == null) return { ...log, status: 'incomplete', candidates: [], allocations: [], reviews };
    const overlaps = await allSql(`SELECT id FROM time_logs other
      WHERE other.id <> ? AND other.start_time IS NOT NULL
        AND datetime(other.start_time) < datetime(?) AND (other.end_time IS NULL OR datetime(other.end_time) > datetime(?))
        AND (EXISTS (SELECT 1 FROM production_task_links p WHERE p.log_id = other.id AND p.employee_id = ?)
          OR (NOT EXISTS (SELECT 1 FROM production_task_links p WHERE p.log_id = other.id) AND
             (other.employee = ? COLLATE NOCASE OR EXISTS (SELECT 1 FROM employee_name_aliases a
               WHERE a.employee_id = ? AND a.name = other.employee COLLATE NOCASE))))
      AND NOT EXISTS (SELECT 1 FROM production_task_link_reviews r WHERE r.rowid =
        (SELECT MAX(rowid) FROM production_task_link_reviews WHERE log_id = other.id) AND r.decision = 'exclude')
      ORDER BY id`, [log.log_id, to, from, log.employee_id, log.employee, log.employee_id], tx);
    const possible = await allSql(`SELECT * FROM production_labor_sessions WHERE employee_id = ? AND started_at < ?
      AND (finished_at IS NULL OR finished_at > ?) ORDER BY started_at,id`, [log.employee_id, to, from], tx);
    const candidates = [];
    for (const session of possible) {
      const start = max(from, session.started_at), end = min(to, session.finished_at || to);
      const breaks = await labor.pauses(session, tx);
      if (session.paused_at) breaks.push([session.paused_at, to]);
      let cursor = start;
      const intervals = [];
      for (const [a, b] of breaks) {
        if (b <= cursor || a >= end) continue;
        if (a > cursor) intervals.push([cursor, a]);
        cursor = max(cursor, b);
      }
      if (cursor < end) intervals.push([cursor, end]);
      const active_ms = intervals.reduce((sum, [a, b]) => sum + elapsed(a, b), 0);
      if (active_ms) candidates.push({ id: session.id, batch_id: session.batch_id, item_id: session.item_id, item: session.item_name,
        revision: session.revision, status: session.status, review_status: session.review_status, intervals, active_ms });
    }
    const snapshot = hash([log, candidates, overlaps.map(row => row.id)]);
    const last = reviews[0];
    const pausedDetail = Boolean(log.paused_seconds) || elapsed(from, to) !== log.duration_seconds * 1000;
    const usable = !overlaps.length && !pausedDetail && Number(log.duration_seconds) > 0;
    const approved = last?.snapshot === snapshot;
    const auto = possible.length === 1 && candidates.length === 1 && candidates[0].id === log.session_id && candidates[0].item_id === log.item_id &&
      candidates[0].active_ms === log.duration_seconds * 1000 && candidates[0].review_status !== 'pending';
    let allocations = [];
    if (usable && approved && last.decision === 'confirm') allocations = JSON.parse(last.allocations);
    else if (usable && !last && auto) {
      const candidate = candidates[0];
      const batch = candidate.batch_id && await batchById(candidate.batch_id, tx);
      const tasks = batch?.tasks.filter(task => task.name === log.task_name) || [];
      allocations = [{ ...candidate, batch_task_id: tasks.length === 1 ? tasks[0].id : null }];
    }
    return { ...log, snapshot, candidates, allocations, reviews,
      status: approved && last.decision === 'exclude' ? 'excluded' : allocations.length ? 'attributed' : 'review',
      overlaps: overlaps.map(x => x.id), crossed: possible.length > 1 || candidates.some(candidate => candidate.id !== log.session_id),
      paused_detail: pausedDetail };
  }

  async function reviewLink(id, body) {
    if (!Number.isSafeInteger(id) || !uuid(body.request_id) || !['confirm', 'exclude'].includes(body.decision)) throw fail('Choose a valid attribution decision.');
    const reason = text(body.reason, 1000);
    if (!reason) throw fail('Enter a review reason.');
    const digest = hash([id, body]);
    return withTransaction(async tx => {
      const replay = await getSql('SELECT id,request_hash FROM production_task_link_reviews WHERE request_id = ?', [body.request_id], tx);
      if (replay) {
        if (replay.request_hash !== digest) throw fail('This request ID was already used.', 409);
        return { id: replay.id };
      }
      const log = await getSql(logSelect + ' WHERE p.log_id = ?', [id], tx);
      if (!log) throw fail('Linked task log not found.', 404);
      const detail = await inspectLink(log, tx);
      if (!detail.snapshot || detail.snapshot !== body.snapshot) throw fail('Attribution changed. Reload the review list.', 409);
      if ((detail.reviews[0]?.id || null) !== (body.previous_review || null)) {
        throw fail('A newer attribution decision exists. Reload the review list.', 409);
      }
      const allocations = [];
      if (body.decision === 'confirm') {
        if (detail.overlaps.length || detail.paused_detail || !Array.isArray(body.sessions) || !body.sessions.length) {
          throw fail('Resolve competing records first. Paused detailed timers cannot be allocated reliably in this phase.', 409);
        }
        const ids = new Set();
        for (const selected of body.sessions) {
          const candidate = detail.candidates.find(session => session.id === selected.id);
          if (!candidate || candidate.item_id !== log.item_id || candidate.review_status === 'pending' || ids.has(candidate.id)) {
            throw fail('Choose distinct, eligible sessions for the recorded product.');
          }
          ids.add(candidate.id);
          const batch = candidate.batch_id && await batchById(candidate.batch_id, tx);
          const selectedTask = selected.task || null;
          if (selectedTask && batch?.tasks.filter(task => task.id === selectedTask && task.name === log.task_name).length !== 1) {
            throw fail('Choose a batch task matching the detailed task name.');
          }
          allocations.push({ ...candidate, batch_task_id: selectedTask });
        }
        const sorted = allocations.flatMap(row => row.intervals).sort((a,b) => a[0].localeCompare(b[0]));
        if (sorted.some((row,i) => i && row[0] < sorted[i - 1][1]) ||
            allocations.reduce((sum,row) => sum + row.active_ms, 0) > log.duration_seconds * 1000) {
          throw fail('The selected intervals overlap or exceed detailed labor.', 409);
        }
      }
      const reviewId = randomUUID();
      await runSql('INSERT INTO production_task_link_reviews VALUES (?,?,?,?,?,?,?,?,?,?)', [
        reviewId, id, body.request_id, digest, body.snapshot, body.decision, JSON.stringify(allocations),
        clock().toISOString(), 'admin', reason
      ], tx);
      return { id: reviewId };
    });
  }

  async function details(query) {
    const from = query.from || centralDay(clock()), to = query.to || from;
    const fromUtc = centralMidnight(from);
    centralMidnight(to);
    const toUtc = centralMidnight(nextDay(to));
    if (from > to || elapsed(fromUtc, toUtc) > 368 * 86400000) throw fail('Choose a valid date range.');
    const rows = await allSql(logSelect + ` WHERE (l.end_time IS NULL AND l.work_date <= ? OR
      datetime(l.start_time) < datetime(?) AND datetime(l.end_time) >= datetime(?))
      ORDER BY l.id DESC`, [to, toUtc, fromUtc]);
    const entries = [];
    const filters = { employee: Number(query.employee) || null, product: Number(query.product) || null, batch: query.batch || null };
    const taskTotals = new Map(), workdays = new Map();
    for (const row of rows) {
      if ((filters.employee && filters.employee !== row.employee_id) || (filters.product && filters.product !== row.item_id)) continue;
      const entry = await inspectLink(row);
      if (filters.batch && !entry.candidates.some(candidate => candidate.batch_id === filters.batch)) continue;
      if (entry.snapshot) {
        for (const candidate of entry.candidates) {
          const batch = candidate.batch_id && await batchById(candidate.batch_id);
          candidate.task_options = batch?.tasks.filter(task => task.name === entry.task_name) || [];
        }
      }
      entries.push(entry);
      for (const allocation of entry.allocations) {
        if (filters.batch && filters.batch !== allocation.batch_id || allocation.status !== 'finished') continue;
        for (const [start,end] of allocation.intervals) {
          let cursor = max(start, fromUtc), limit = min(end, toUtc);
          while (cursor < limit) {
            const date = centralDay(new Date(cursor));
            const boundary = min(centralMidnight(nextDay(date)), limit);
            const amount = elapsed(cursor, boundary);
            taskTotals.set(row.task_name || 'Unknown task', (taskTotals.get(row.task_name || 'Unknown task') || 0) + amount);
            workdays.set(date, (workdays.get(date) || 0) + amount);
            cursor = boundary;
          }
        }
      }
    }
    const standalone = await allSql(`SELECT COALESCE(t.name,'Unknown task') AS task, COUNT(*) AS entries, SUM(COALESCE(l.duration_seconds,0))*1000 AS active_ms
      FROM time_logs l LEFT JOIN tasks t ON t.id = l.task_id LEFT JOIN production_task_links p ON p.log_id = l.id
      WHERE p.log_id IS NULL AND l.end_time IS NOT NULL AND l.quantity IS NOT NULL AND l.work_date BETWEEN ? AND ?
      GROUP BY t.name ORDER BY t.name`, [from, to]);
    return { entries, taskTotals: [...taskTotals], workdays: [...workdays], standalone };
  }

  function batchLogRows(batchId,tx) {
    return allSql(logSelect + ` WHERE l.end_time IS NOT NULL AND EXISTS (
      SELECT 1 FROM production_labor_sessions s WHERE s.batch_id = ? AND s.employee_id = p.employee_id
        AND s.status = 'finished' AND s.review_status <> 'pending'
        AND julianday(s.started_at) < julianday(l.end_time) AND julianday(s.finished_at) > julianday(l.start_time)
    )`,[batchId],tx);
  }

  // Completed-batch measurements require current, explicit attribution review.
  // Keep the existing automatic attribution policy for historical reporting.
  async function reviewedBatchAttributions(batchId, tx, includeAutomatic=false) {
    const entries = [];
    for (const row of await batchLogRows(batchId,tx)) {
      const entry = await inspectLink(row,tx);
      const decision = entry.reviews[0];
      if (decision?.decision === 'exclude' && decision.snapshot === entry.snapshot && entry.status === 'excluded') continue;
      const reviewed = decision?.decision === 'confirm' && decision.snapshot === entry.snapshot &&
        entry.status === 'attributed';
      entries.push({ logId: row.log_id, taskId: row.task_id, reviewed, reviewId: reviewed ? decision.id : null,
        allocations: reviewed||includeAutomatic&&entry.status==='attributed'&&!decision ? entry.allocations.filter(allocation => allocation.batch_id === batchId) : [] });
    }
    return entries;
  }

  async function attributedBatch(batchId, byTask=false) {
    const rows = await batchLogRows(batchId);
    let milliseconds = 0;
    const tasks = new Map();
    for (const row of rows) {
      const entry = await inspectLink(row);
      for (const allocation of entry.allocations) {
        if (allocation.batch_id !== batchId || allocation.status !== 'finished' || allocation.review_status === 'pending') continue;
        milliseconds += allocation.active_ms;
        if (row.task_id != null) tasks.set(row.task_id,(tasks.get(row.task_id)||0)+allocation.active_ms);
      }
    }
    return byTask ? { milliseconds, tasks:Object.fromEntries(tasks) } : milliseconds;
  }

  function register(app) {
    const route = (method, path, handler) => app[method](path, async (req,res) => {
      try { res.set('Cache-Control','no-store').json(await handler(req)); }
      catch (error) {
        if (!error.status) console.error('Production evidence:', error.message);
        res.status(error.status || 500).json({message: error.status ? error.message : 'Could not load or save production evidence.'});
      }
    });
    route('get', '/production-output/:batch', req => output(req.params.batch));
    route('post', '/production-output/:batch', req => recordOutput(req.params.batch, req.body || {}));
    route('get', '/admin/production-output', async () => (await allSql(`SELECT batch_id AS id, MAX(recorded_at) AS last_update,
      MIN(batch_snapshot) AS snapshot FROM production_output_events GROUP BY batch_id ORDER BY last_update DESC`))
      .map(row => ({ id: row.id, ...JSON.parse(row.snapshot) })));
    route('post', '/admin/production-output/:batch', req => recordOutput(req.params.batch, req.body || {}, true));
    route('get', '/admin/production-task-links', req => details(req.query));
    route('post', '/admin/production-task-links/:id/review', req => reviewLink(Number(req.params.id), req.body || {}));
  }
  return { initialize, register, output, recordOutput, startDetailed, reviewLink, details, attributedBatch, reviewedBatchAttributions, progressOutput };
};
