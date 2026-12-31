const { randomUUID, createHash } = require('node:crypto');
const { KEYS } = require('./batch-checklist');
const { batches, generatedTasks, uuid } = require('./production-identity');

const fail = (message, status = 400) => Object.assign(new Error(message), { status });
const centralClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23'
});
const datePattern = /^\d{4}-\d\d-\d\d$/;
const stampPattern = /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/;
const phases = ['cooking', 'processing', 'packaging', 'other'];
const minTimestamp = (a, b) => a < b ? a : b;
const ms = value => Date.parse(value);
const duration = (start, end) => Math.max(0, ms(end) - ms(start));
const open = "status IN ('running','paused')";

function centralDay(value) {
  const parts = Object.fromEntries(centralClock.formatToParts(value).map(part => [part.type, part.value]));
  return `${parts.year}-${parts.month}-${parts.day}`;
}
function day(value) {
  if (typeof value !== 'string' || !datePattern.test(value) || !Number.isFinite(ms(value)) ||
      new Date(value).toISOString().slice(0, 10) !== value) throw fail('Choose a valid work date.');
  return value;
}
function centralMidnight(date) {
  const target = ms(day(date));
  let candidate = target;
  for (let attempt = 0; attempt < 3; attempt++) {
    const p = Object.fromEntries(centralClock.formatToParts(candidate).map(part => [part.type, part.value]));
    const local = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second);
    candidate += target - local;
  }
  return new Date(candidate).toISOString();
}
function nextDay(date) { return new Date(ms(date) + 86_400_000).toISOString().slice(0, 10); }
function positiveId(value, label) {
  const id = Number(value);
  if (!Number.isSafeInteger(id) || id < 1) throw fail(`Choose a valid ${label}.`);
  return id;
}
function timestamp(value) {
  if (typeof value !== 'string' || !stampPattern.test(value) || !Number.isFinite(ms(value)) ||
      new Date(value).toISOString() !== value) throw fail('Enter a valid start and finish time.');
  return value;
}
function correctionTimestamp(utc, local) {
  if (!local) return timestamp(utc);
  const workday=day(local.date);
  if (!/^([01]\d|2[0-3]):[0-5]\d(:[0-5]\d)?$/.test(local.time || '')) throw fail('Enter a valid local time.');
  const time=local.time.length===5?local.time+':00':local.time;
  const target=Date.parse(workday+'T'+time+'Z');
  const matching=[5,6].map(hours=>new Date(target+hours*3600000)).filter(value=>{
    const parts=Object.fromEntries(centralClock.formatToParts(value).map(({type,value})=>[type,value]));
    return [parts.year,parts.month,parts.day].join('-')===workday &&
      [parts.hour,parts.minute,parts.second].join(':')===time;
  });
  if(!matching.length) throw fail('This local time does not exist because the clocks move forward.');
  if(matching.length>1 && !['first','second'].includes(local.occurrence)) throw fail('This time occurs twice. Choose its first or second occurrence.');
  return matching[matching.length>1&&local.occurrence==='second'?1:0].toISOString();
}
function notes(value, limit = 2000) {
  if (value == null) return '';
  if (typeof value !== 'string' || value.length > limit) throw fail(`Text must be at most ${limit} characters.`);
  return value.trim();
}

module.exports = function createProductionLabor({ runSql, getSql, allSql, withTransaction, calendarRows, parseCalendar,
  batchAliases = {}, clock = () => new Date() }) {
  async function initialize() {
    await runSql(`CREATE TABLE IF NOT EXISTS production_labor_sessions (
      id TEXT PRIMARY KEY, employee_id INTEGER NOT NULL REFERENCES employee_choices(id),
      employee_name TEXT NOT NULL, item_id INTEGER NOT NULL REFERENCES items(id), item_name TEXT NOT NULL,
      batch_id TEXT, batch_snapshot TEXT, phase TEXT,
      started_at TEXT NOT NULL, finished_at TEXT, paused_at TEXT,
      active_ms INTEGER NOT NULL DEFAULT 0, paused_ms INTEGER NOT NULL DEFAULT 0,
      status TEXT NOT NULL CHECK(status IN ('running','paused','finished')),
      source TEXT NOT NULL, revision INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL, updated_at TEXT NOT NULL, notes TEXT NOT NULL DEFAULT '',
      review_status TEXT NOT NULL DEFAULT 'none' CHECK(review_status IN ('none','pending','corrected'))
    )`);
    await runSql(`CREATE UNIQUE INDEX IF NOT EXISTS production_one_open_employee ON production_labor_sessions(employee_id) WHERE ${open}`);
    await runSql('CREATE INDEX IF NOT EXISTS production_labor_dates ON production_labor_sessions(started_at, finished_at)');
    await runSql('CREATE INDEX IF NOT EXISTS production_labor_batch ON production_labor_sessions(batch_id)');
    await runSql(`CREATE TABLE IF NOT EXISTS production_activity_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT, session_id TEXT NOT NULL REFERENCES production_labor_sessions(id),
      next_session_id TEXT REFERENCES production_labor_sessions(id),
      action TEXT NOT NULL, effective_at TEXT NOT NULL, recorded_at TEXT NOT NULL,
      actor TEXT NOT NULL, request_id TEXT NOT NULL UNIQUE, request_hash TEXT NOT NULL,
      details TEXT NOT NULL DEFAULT '{}'
    )`);
    await runSql('CREATE INDEX IF NOT EXISTS production_activity_session ON production_activity_events(session_id, id)');
    await require('./production-labor-allocation').initialize(runSql);
  }
  const active = (employee, tx) => getSql(`SELECT * FROM production_labor_sessions WHERE employee_id = ? AND ${open}`, [employee], tx);
  const byId = (id, tx) => getSql('SELECT * FROM production_labor_sessions WHERE id = ?', [id], tx);
  const readProducts = tx => allSql("SELECT id, name FROM items WHERE lower(name) NOT IN ('delivery order','swag') ORDER BY name", [], tx);
  const record = (session, next, action, effective, recorded, actor, request, hash, details, tx) => runSql(
    `INSERT INTO production_activity_events
     (session_id,next_session_id,action,effective_at,recorded_at,actor,request_id,request_hash,details) VALUES (?,?,?,?,?,?,?,?,?)`,
    [session, next, action, effective, recorded, actor, request, hash, JSON.stringify(details)], tx);
  function state(session) {
    return { session: session || null, now: clock().toISOString() };
  }

  async function choices(tx, exactBatchId, { includeCompleted = false, strictProduct = false } = {}) {
    const products = await readProducts(tx);
    const days = await calendarRows(tx, exactBatchId);
    const today = centralDay(clock());
    const owners = new Map();
    for (const row of days) {
      for (const entry of batches(parseCalendar(row.tasks))) {
        const id = entry.batch.batch_id;
        if (!uuid(id) || (exactBatchId && id !== exactBatchId)) continue;
        if (!owners.has(id)) owners.set(id, []);
        owners.get(id).push({ entry, date: row.schedule_date, tasks: generatedTasks(parseCalendar(row.tasks)), archive:require("./legacy-task-archive").archiveInfo(parseCalendar(row.tasks),entry,row.schedule_date) });
      }
    }
    const linked = [];
    for (const [id, matches] of owners) {
      if (matches.length !== 1) continue;
      const [{ entry, date, tasks, archive }] = matches;
      if(!includeCompleted&&archive.allArchived)continue;
      const { batch, name, index, type } = entry;
      if(batch.legacyProductionHistory?.historical&&!includeCompleted)continue;
      const processKeys=require('./standard-processes').keysFor(batch);
      const completed = processKeys.filter(key => batch.checklist?.[key]).length;
      if (!exactBatchId && !includeCompleted && date < today && completed === processKeys.length) continue;
      const exact = products.filter(item => item.name === name);
      const aliases = products.filter(item => item.name === batchAliases[name]);
      const identified=batch.processPlan?.itemId?products.filter(item=>item.id===batch.processPlan.itemId):[];
      const matchesByName = identified.length?identified:strictProduct ? [...new Set([...exact,...aliases])] : exact.length ? exact : aliases;
      if (matchesByName.length !== 1) continue;
      linked.push({ id, item_id: matchesByName[0].id, item_name: matchesByName[0].name, label: name,
        date, units: batch.units || '', processPlan:batch.processPlan??null,legacyProductionHistory:batch.legacyProductionHistory??null, metrc: batch.metrc_number || '', number: index + 1, company: type,
        tasks: tasks.filter(({task}) => exactBatchId&&task.batch_id === id && uuid(task.batch_task_id)&&(includeCompleted||!require("./legacy-task-archive").fullyArchived(task,date))).map(({task}) => ({id: task.batch_task_id, name: task.text})),
        status: completed === processKeys.length ? 'Completed' : completed ? 'In progress' : date < today ? 'Outstanding' : 'Scheduled' });
    }
    const rank = batch => batch.date === today ? 0 : batch.date < today ? 1 : 2;
    linked.sort((a, b) => rank(a) - rank(b) || a.date.localeCompare(b.date) || a.number - b.number);
    return { products, batches: linked };
  }

  function requestIdentity(body, fields) {
    if (!uuid(body.request_id)) throw fail('A valid request ID is required.');
    return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
  }
  async function replay(body, hash, tx) {
    const prior = await getSql('SELECT request_hash, session_id FROM production_activity_events WHERE request_id = ?', [body.request_id], tx);
    if (prior && prior.request_hash !== hash) throw fail('This request ID was used for a different operation.', 409);
    return prior;
  }
  async function start(employee, target, time, tx) {
    const id = randomUUID();
    await runSql(`INSERT INTO production_labor_sessions
      (id,employee_id,employee_name,item_id,item_name,batch_id,batch_snapshot,phase,started_at,status,source,created_at,updated_at)
      VALUES (?,?,?,?,?,?,?,?,?,'running','timer',?,?)`, [
      id, employee.id, employee.name, target.item.id, target.item.name, target.batch?.id ?? null,
      target.batch ? JSON.stringify(target.batch) : null, target.phase, time, time, time
    ], tx);
    return id;
  }

  async function transition(body) {
    const employeeId = positiveId(body.employee_id, 'employee');
    const { action } = body;
    if (!['start','pause','resume','finish','switch','phase'].includes(action)) throw fail('Choose a valid production action.');
    const targetRequired = action === 'start' || action === 'switch';
    const itemId = targetRequired ? positiveId(body.item_id, 'product') : null;
    const batchId = targetRequired ? body.batch_id || null : null;
    const phase = targetRequired || action === 'phase' ? body.phase || null : null;
    if (batchId && !uuid(batchId) || phase && !phases.includes(phase)) throw fail('Choose a valid batch or phase.');
    const hash = requestIdentity(body, [action, employeeId, body.session_id, body.revision, itemId, batchId, phase]);
    return withTransaction(async tx => {
      if (await replay(body, hash, tx)) return state(await active(employeeId, tx));
      const employee = await getSql('SELECT id, name, active FROM employee_choices WHERE id = ?', [employeeId], tx);
      if (!employee) throw fail('Employee not found.', 404);
      const current = await active(employeeId, tx);
      if (action === 'start' ? current : !current || body.session_id !== current.id || body.revision !== current.revision) {
        throw fail('The current production session changed. Refresh and try again.', 409);
      }
      if (targetRequired && !employee.active) throw fail('This employee is retired.');
      let target;
      if (targetRequired) {
        const item = await getSql("SELECT id,name FROM items WHERE id = ? AND lower(name) NOT IN ('delivery order','swag')", [itemId], tx);
        if (!item) throw fail('That production item is unavailable.');
        const batch = batchId ? (await choices(tx, batchId)).batches[0] : null;
        if (batchId && (!batch || batch.item_id !== itemId)) throw fail('That batch is unavailable for this product.', 409);
        if (action === 'switch' && current.item_id === itemId && current.batch_id === batchId && current.phase === phase) {
          throw fail('Choose a different product or batch.');
        }
        target = { item, batch, phase };
      }
      const time = clock().toISOString();
      const lastEvent = current && await getSql(`SELECT effective_at FROM production_activity_events
        WHERE session_id = ? OR next_session_id = ? ORDER BY id DESC LIMIT 1`, [current.id, current.id], tx);
      if (current && (time < current.updated_at || (lastEvent && time < lastEvent.effective_at))) throw fail('The server clock is behind this session. Try again shortly.', 409);
      const actor = `employee:${employeeId}`;
      if (action === 'start') {
        const id = await start(employee, target, time, tx);
        await record(id, null, action, time, time, actor, body.request_id, hash, { phase }, tx);
      } else if (action === 'phase') {
        if (current.phase === phase) throw fail('Choose a different phase.');
        await runSql('UPDATE production_labor_sessions SET phase = ?, updated_at = ?, active_ms = ?, revision = revision + 1 WHERE id = ?',
          [phase, time, current.status === 'running' ? duration(current.started_at, time) - current.paused_ms : current.active_ms, current.id], tx);
        await record(current.id, null, action, time, time, actor, body.request_id, hash, { from: current.phase, phase }, tx);
      } else {
        if (action === 'pause' && current.status !== 'running' || action === 'resume' && current.status !== 'paused') {
          throw fail('This session is already in a different state.', 409);
        }
        const finishing = action === 'finish' || action === 'switch';
        const paused = current.paused_ms + (current.paused_at ? duration(current.paused_at, time) : 0);
        const nextStatus = finishing ? 'finished' : action === 'pause' ? 'paused' : 'running';
        const pausedAt = action === 'pause' ? time : null;
        const activeMs = duration(current.started_at, time) - paused;
        await runSql(`UPDATE production_labor_sessions SET status = ?, finished_at = ?, paused_at = ?, paused_ms = ?,
          active_ms = ?, updated_at = ?, revision = revision + 1 WHERE id = ?`,
          [nextStatus, finishing ? time : null, pausedAt, paused, activeMs, time, current.id], tx);
        const next = action === 'switch' ? await start(employee, target, time, tx) : null;
        await record(current.id, next, action, time, time, actor, body.request_id, hash, next ? { next_phase: phase } : {}, tx);
      }
      return state(await active(employeeId, tx));
    });
  }

  async function pauses(session, tx) {
    const events = await allSql(`SELECT action,effective_at FROM production_activity_events
      WHERE session_id = ? AND action IN ('pause','resume','finish','switch') ORDER BY id`, [session.id], tx);
    const result = [];
    let start;
    for (const event of events) {
      if (event.action === 'pause') start = event.effective_at;
      else if (start) { result.push([start, event.effective_at]); start = undefined; }
    }
    return result;
  }

  async function phaseLabor(session, from, to, tx) {
    const changes = await allSql(`SELECT effective_at,details FROM production_activity_events
      WHERE session_id = ? AND action = 'phase' ORDER BY id`, [session.id],tx);
    const breaks = await pauses(session,tx);
    const totals = { cooking: 0, processing: 0, packaging: 0, unclassified: 0 };
    let phase = changes.length ? JSON.parse(changes[0].details).from : session.phase;
    let cursor = session.started_at;
    const cutoff = session.finished_at < to ? session.finished_at : to;
    function add(end) {
      const start = cursor > from ? cursor : from;
      if (end > start) {
        const paused = breaks.reduce((sum, [a, b]) => sum + duration(a > start ? a : start, b < end ? b : end), 0);
        totals[Object.hasOwn(totals, phase) ? phase : 'unclassified'] += duration(start, end) - paused;
      }
      if (end > cursor) cursor = end;
    }
    for (const change of changes) {
      if (change.effective_at > cutoff) break;
      add(change.effective_at);
      phase = JSON.parse(change.details).phase;
    }
    add(cutoff);
    return totals;
  }

  async function conflicts(session,start,finish,tx) {
    const rows=await allSql(`SELECT id,employee_name,item_name,batch_id,batch_snapshot,started_at,finished_at,status
      FROM production_labor_sessions WHERE employee_id=? AND id<>? AND started_at<?
        AND (finished_at IS NULL OR finished_at>?) ORDER BY started_at,id`,[session.employee_id,session.id,finish,start],tx);
    return rows.map(row=>({...row,overlap_ms:duration(row.started_at>start?row.started_at:start,
      row.finished_at&&row.finished_at<finish?row.finished_at:finish)}));
  }
  async function correctionPreview(session,body,tx) {
    const start=correctionTimestamp(body.started_at,body.start_local), finish=correctionTimestamp(body.finished_at,body.finish_local);
    if(start>=finish || finish>clock().toISOString()) throw fail('Enter a valid finished interval.');
    if(!session || session.status!=='finished' || session.revision!==body.revision) throw fail('Only an unchanged, finished session can be corrected.',409);
    const intervals=await pauses(session,tx);
    if(intervals.some(([from,to])=>from<start||to>finish)) throw fail('Corrected boundaries must preserve every recorded pause.');
    const paused=intervals.reduce((sum,[from,to])=>sum+duration(from,to),0);
    return {start,finish,duration_ms:duration(start,finish),paused_ms:paused,
      active_ms:duration(start,finish)-paused,conflicts:await conflicts(session,start,finish,tx)};
  }
  async function reviewContext(id) {
    const session=await byId(id);
    if(!session) throw fail('Session not found.',404);
    const event=await getSql(`SELECT details FROM production_activity_events WHERE session_id=? AND action='correction_review'
      ORDER BY id DESC LIMIT 1`,[id]);
    const evidence=event?JSON.parse(event.details):null;
    const interval=evidence?.proposed || session;
    const matches=interval.started_at&&interval.finished_at?await conflicts(session,interval.started_at,interval.finished_at):[];
    const reason=evidence?.overlapping_session_id ? 'A proposed correction overlapped another session. The saved interval was retained.' :
      matches.length ? 'This interval overlaps another session for the same employee.' :
      'This record was flagged for review. Its audit history does not identify a conflicting session or specific condition.';
    return {reason,conflicts:matches};
  }

  async function correct(id, body) {
    const start = correctionTimestamp(body.started_at,body.start_local), finish = correctionTimestamp(body.finished_at,body.finish_local);
    const reason = notes(body.reason), entryNotes = notes(body.notes);
    if (!reason || start >= finish || finish > clock().toISOString()) throw fail('Enter a correction reason and a valid finished interval.');
    const hash = requestIdentity(body, ['correction', id, body.revision, start, finish, reason, entryNotes]);
    return withTransaction(async tx => {
      if (await replay(body, hash, tx)) return byId(id, tx);
      const session = await byId(id, tx);
      const preview=await correctionPreview(session,body,tx);
      const [overlap]=preview.conflicts;
      const now = clock().toISOString();
      const details = { prior: session, proposed: { started_at: start, finished_at: finish, notes: entryNotes }, reason,
        overlapping_session_id: overlap?.id ?? null };
      if (overlap) {
        await runSql(`UPDATE production_labor_sessions SET review_status = 'pending', updated_at = ?, revision = revision + 1 WHERE id = ?`, [now, id], tx);
      } else {
        await runSql(`UPDATE production_labor_sessions SET started_at = ?, finished_at = ?, active_ms = ?, paused_ms = ?,
          notes = ?, review_status = 'corrected', updated_at = ?, revision = revision + 1 WHERE id = ?`,
          [start, finish, preview.active_ms, preview.paused_ms, entryNotes, now, id], tx);
      }
      await record(id, null, overlap ? 'correction_review' : 'correction', start, now, 'admin', body.request_id, hash, details, tx);
      return byId(id, tx);
    });
  }

  async function report(query) {
    const fromDay = day(query.from || centralDay(clock()));
    const toDay = day(query.to || fromDay);
    if (fromDay > toDay || duration(fromDay, toDay) > 366 * 86_400_000) throw fail('Choose a date range of up to 367 days.');
    const from = centralMidnight(fromDay), to = centralMidnight(nextDay(toDay));
    const conditions = ['s.started_at < ?', '(s.finished_at IS NULL OR s.finished_at > ?)'];
    const args = [to, from];
    for (const [key, column] of [['employee', 'employee_id'], ['product', 'item_id']]) {
      if (query[key]) { conditions.push(`s.${column} = ?`); args.push(positiveId(query[key], key)); }
    }
    if (query.batch) {
      if (!uuid(query.batch)) throw fail('Choose a valid batch.');
      conditions.push('s.batch_id = ?');
      args.push(query.batch);
    }
    if (query.status) {
      if (!['running','paused','finished','review'].includes(query.status)) throw fail('Choose a valid status.');
      if (query.status === 'review') conditions.push("s.review_status = 'pending'");
      else { conditions.push('s.status = ?'); args.push(query.status); }
    }
    if (query.link === 'linked') conditions.push('s.batch_id IS NOT NULL');
    if (query.link === 'unlinked') conditions.push('s.batch_id IS NULL');
    const sessions = await allSql(`SELECT s.* FROM production_labor_sessions s
      WHERE ${conditions.join(' AND ')} ORDER BY s.started_at DESC, s.id`, args);
    const totals = { employee: new Map(), product: new Map(), batch: new Map(), phase: new Map(), workday: new Map() };
    for (const name of ['cooking', 'processing', 'packaging', 'unclassified']) totals.phase.set(name, { id: name, name, active_ms: 0 });
    for (const session of sessions) {
      if (session.status !== 'finished' || session.review_status === 'pending') continue;
      const start = session.started_at > from ? session.started_at : from;
      const end = session.finished_at < to ? session.finished_at : to;
      const paused = start === session.started_at && end === session.finished_at ? session.paused_ms
        : (await pauses(session)).reduce((sum, [a, b]) => sum + duration(a > start ? a : start, b < end ? b : end), 0);
      session.report_active_ms = Math.max(0, duration(start, end) - paused);
      session.phase_active_ms = await phaseLabor(session, from, to);
      for (const [phase, amount] of Object.entries(session.phase_active_ms)) totals.phase.get(phase).active_ms += amount;
      const pauseIntervals = await pauses(session);
      for (let cursor = start; cursor < end;) {
        const date = centralDay(new Date(cursor));
        const edge = minTimestamp(centralMidnight(nextDay(date)), end);
        const pausedInDay = pauseIntervals.reduce((sum, [a, b]) =>
          sum + duration(a > cursor ? a : cursor, b < edge ? b : edge), 0);
        const existing = totals.workday.get(date) || { id: date, name: date, active_ms: 0 };
        existing.active_ms += duration(cursor, edge) - pausedInDay;
        totals.workday.set(date, existing);
        cursor = edge;
      }
      const snapshot = session.batch_snapshot ? JSON.parse(session.batch_snapshot) : null;
      for (const [type, key, label] of [
        ['employee', session.employee_id, session.employee_name], ['product', session.item_id, session.item_name],
        ['batch', session.batch_id, snapshot && `${snapshot.label} · ${snapshot.date} · Batch ${snapshot.number}`]
      ]) {
        if (key == null) continue;
        const total = totals[type].get(key) || { id: key, name: label, active_ms: 0 };
        total.active_ms += session.report_active_ms;
        totals[type].set(key, total);
      }
    }
    return { sessions, now: clock().toISOString(), totals: Object.fromEntries(Object.entries(totals).map(([key, values]) => [key, [...values.values()]])) };
  }

  async function operationsActivity(today) {
    const { sessions, totals, now } = await report({ from: today, to: today });
    const activeSessions = sessions.filter(session => session.status === 'running' || session.status === 'paused');
    return {
      finalizedMs: totals.workday.find(row => row.id === today)?.active_ms ?? 0,
      reviewCount: sessions.filter(session => session.review_status === 'pending').length,
      activeCount: activeSessions.length,
      sessions: activeSessions.slice(0, 8).map(session => ({
        employee: session.employee_name, item: session.item_name, status: session.status,
        batch: session.batch_snapshot ? JSON.parse(session.batch_snapshot).number : null,
        activeMs: session.active_ms + (session.status === 'running' ? duration(session.updated_at, now) : 0)
      }))
    };
  }

  function register(app) {
    const route = (method, path, handler) => app[method](path, async (req, res) => {
      try { res.set('Cache-Control', 'no-store').json(await handler(req)); }
      catch (error) {
        if (!error.status) console.error('Production labor:', error.message);
        res.status(error.status || 500).json({ message: error.status ? error.message : 'Production labor could not be saved or loaded. Refresh the current session before trying again.' });
      }
    });
    route('get', '/production-labor/roster', () => allSql('SELECT id,name FROM employee_choices WHERE active = 1 ORDER BY name'));
    route('get', '/production-labor/options', async () => {
      const roster = await allSql(`SELECT id, name FROM employee_choices
        WHERE active = 1 OR id IN (SELECT employee_id FROM production_labor_sessions WHERE ${open}) ORDER BY name`);
      return { employees: roster, ...await choices() };
    });
    route('get', '/production-labor/active/:employee', async req => state(await active(positiveId(req.params.employee, 'employee'))));
    route('post', '/production-labor/transition', req => transition(req.body || {}));
    route('get', '/admin/production-labor', req => report(req.query));
    route('get', '/admin/production-labor/options', async () => ({
      employees: await allSql('SELECT id,name FROM employee_choices ORDER BY name'),
      products: await readProducts(),
      batches: (await allSql('SELECT batch_id AS id, MIN(batch_snapshot) AS snapshot FROM production_labor_sessions WHERE batch_id IS NOT NULL GROUP BY batch_id'))
        .map(row => ({ id: row.id, ...JSON.parse(row.snapshot) }))
    }));
    route('get', '/admin/production-labor/:id/history', req => allSql(`SELECT id,action,effective_at,recorded_at,actor,next_session_id,details
      FROM production_activity_events WHERE session_id = ? OR next_session_id = ? ORDER BY id`, [req.params.id, req.params.id]));
    route('get', '/admin/production-labor/:id/review-context', req => reviewContext(req.params.id));
    route('post', '/admin/production-labor/:id/correction-preview', async req =>
      correctionPreview(await byId(req.params.id),req.body || {}));
    route('post', '/admin/production-labor/:id/correct', req => correct(req.params.id, req.body || {}));
  }

  async function batchPhaseActual(batchId,batch) {
    const sessions=await allSql(`SELECT * FROM production_labor_effective_sessions WHERE batch_id=? AND
      status='finished' AND review_status<>'pending'`,[batchId]);
    const totals={};
    for(const session of sessions) {
      if(batch?.processPlan?.transition?.bulk&&session.started_at<(batch.processPlan.transition.legacyCutoff||batch.processPlan.transition.recordedAt))continue;
      const phases=await phaseLabor(session,session.started_at,session.finished_at);
      for(const [phase,milliseconds] of Object.entries(phases))if(milliseconds>0)totals[phase]=(totals[phase]||0)+milliseconds;
    }
    return totals;
  }
  const batchActualColumns = `SUM(CASE WHEN status = 'finished' AND review_status <> 'pending' THEN active_ms END) AS finalized,
    SUM(CASE WHEN review_status <> 'pending' AND status = 'running' THEN
      MAX(0, ROUND((julianday(?) - julianday(started_at)) * 86400000) - paused_ms)
      WHEN review_status <> 'pending' AND status = 'paused' THEN active_ms END) AS provisional,
    COUNT(CASE WHEN status IN ('running','paused') THEN 1 END) AS open,
    COUNT(CASE WHEN review_status = 'pending' THEN 1 END) AS pending`;

  async function batchActuals(batchIds,batches=[]) {
    const result = new Map();
    for (let index = 0; index < batchIds.length; index += 200) {
      const ids = batchIds.slice(index,index+200);
      const rows = await allSql(`SELECT batch_id, ${batchActualColumns} FROM production_labor_effective_sessions
        WHERE batch_id IN (${ids.map(()=>'?').join(',')}) GROUP BY batch_id`,[clock().toISOString(),...ids]);
      for (const row of rows) result.set(row.batch_id,row);
    }
    for(const batch of batches.filter(batch=>batch.processPlan?.transition?.bulk)){
      const row=await getSql(`SELECT ${batchActualColumns} FROM production_labor_effective_sessions WHERE batch_id=? AND started_at>=?`,[clock().toISOString(),batch.id,(batch.processPlan.transition.legacyCutoff||batch.processPlan.transition.recordedAt)]);
      result.set(batch.id,row);
    }
    const products=[...new Set(batches.map(batch=>batch.itemId).filter(id=>id!=null))];
    const unlinked=new Map();
    for(let index=0;index<products.length;index+=200) {
      const ids=products.slice(index,index+200);
      const counts=await allSql(`SELECT item_id,COUNT(*) AS count FROM production_labor_effective_sessions WHERE batch_id IS NULL
        AND item_id IN (${ids.map(()=>'?').join(',')}) GROUP BY item_id`,ids);
      for(const row of counts)unlinked.set(row.item_id,row.count);
    }
    for(const batch of batches)result.set(batch.id,{...result.get(batch.id),unlinked:unlinked.get(batch.itemId)||0});
    return result;
  }
  async function batchActual(batchId, itemId,batch) {
    const [totals,unlinked] = await Promise.all([batchActuals([batchId],batch?[batch]:[]),
      getSql('SELECT COUNT(*) AS count FROM production_labor_effective_sessions WHERE batch_id IS NULL AND item_id = ?',[itemId])]);
    return { finalized:null,provisional:null,open:0,pending:0,...totals.get(batchId),unlinked:unlinked.count };
  }

  return { initialize, register, transition, report, operationsActivity, correct, choices, pauses, batchActual, batchActuals, batchPhaseActual,sessionPhaseActual:(session,tx)=>phaseLabor(session,session.started_at,session.finished_at,tx) };
};

module.exports.centralMidnight = centralMidnight;
module.exports.nextDay = nextDay;
module.exports.centralDay = centralDay;

module.exports.correctionTimestamp=correctionTimestamp;
