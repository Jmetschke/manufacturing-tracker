const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const createLabor = require('../server/production-labor');
const createEvidence = require('../server/production-evidence');

async function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`CREATE TABLE employee_choices(id INTEGER PRIMARY KEY, name TEXT, active INTEGER);
    INSERT INTO employee_choices VALUES (1,'Alex',1),(2,'Sam',1);
    CREATE TABLE employee_name_aliases(employee_id INTEGER, name TEXT);
    CREATE TABLE items(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO items VALUES (1,'Alpha');
    CREATE TABLE tasks(id INTEGER PRIMARY KEY, name TEXT);
    INSERT INTO tasks VALUES (1,'Packaging');
    CREATE TABLE time_logs(id INTEGER PRIMARY KEY, item_id INTEGER, task_id INTEGER, employee TEXT, work_date TEXT,
      start_time TEXT, end_time TEXT, paused_seconds INTEGER, duration_seconds INTEGER, quantity REAL, dispensary_name TEXT);
    INSERT INTO time_logs VALUES (1,1,1,'Legacy','2026-12-09','2026-12-09 15:00:00','2026-12-09 16:00:00',0,3600,42,NULL)`);
  const batch = randomUUID(), next = randomUUID(), date = '2026-12-09';
  const calendar = { schedule_date: date, tasks: { batchHijnx: [
    { batch_id: batch, item: 'Alpha', units: '20' }, { batch_id: next, item: 'Alpha', units: '30' }
  ] } };
  let now = new Date(date + 'T15:00:00Z');
  let pending = Promise.resolve();
  const store = {
    runSql: async (sql, args = []) => { const result = db.prepare(sql).run(...args); return { lastID: result.lastInsertRowid }; },
    getSql: async (sql, args = []) => db.prepare(sql).get(...args),
    allSql: async (sql, args = []) => db.prepare(sql).all(...args),
    withTransaction: operation => {
      const job = pending.then(async () => {
        db.exec('BEGIN IMMEDIATE');
        try { const result = await operation(db); db.exec('COMMIT'); return result; }
        catch (error) { db.exec('ROLLBACK'); throw error; }
      });
      pending = job.catch(() => {});
      return job;
    },
    clock: () => now
  };
  const labor = createLabor({ ...store, parseCalendar: value => value, calendarRows: async () => [calendar] });
  const evidence = createEvidence({ ...store, labor });
  await labor.initialize();
  await evidence.initialize();
  const transition = async (hour, action, session, batch_id, employee_id = 1) => {
    now = new Date(date + 'T' + hour + ':00Z');
    return (await labor.transition({ action, request_id: randomUUID(), employee_id,
      session_id: session?.id, revision: session?.revision, item_id: 1, batch_id })).session;
  };
  const record = (body, admin) => evidence.recordOutput(batch, { request_id: randomUUID(), employee_id: 1,
    kind: 'accepted', basis: 'retail unit', ...body }, admin);
  const timer = async (session, start, end, seconds) => {
    const input = { item_id: 1, task_id: 1, employee: 'Alex', work_date: date,
      production_session_id: session.id, production_request_id: randomUUID() };
    const first = await evidence.startDetailed(input);
    assert.equal((await evidence.startDetailed(input)).log_id, first.log_id);
    db.prepare('UPDATE time_logs SET start_time=?, end_time=?, duration_seconds=?, quantity=12 WHERE id=?')
      .run(date + ' ' + start + ':00', date + ' ' + end + ':00', seconds, first.log_id);
    return Number(first.log_id);
  };
  return { db, calendar, labor, evidence, batch, next, date, transition, record, timer };
}

test('concurrent incremental output, replay, basis confirmation, movement and corrections preserve independent labor and checklist', async t => {
  const { calendar, labor, evidence, batch, date, transition, record } = await fixture(t);
  const alex = await transition('15:00', 'start', null, batch);
  const sam = await transition('15:00', 'start', null, batch, 2);
  const request_id = randomUUID();
  const [first, replay] = await Promise.all([record({ request_id, quantity: 8 }), record({ request_id, quantity: 8 }), record({ quantity: 2 })]);
  assert.equal(first.id, replay.id);
  await assert.rejects(record({ request_id, quantity: 9 }), { status: 409 });
  await record({ kind: 'rejected', quantity: 2 });
  await record({ quantity: 100, basis: 'g' });
  await record({ quantity: 20, phase: 'packaging' });
  assert.equal((await evidence.output(batch)).remaining, null);
  await record({ kind: 'plan', planned: 20, reason: 'Target confirmed' }, true);
  const initial = await evidence.output(batch);
  assert.equal(initial.remaining, 10);
  assert.match(initial.warnings.join(' '), /different basis/);
  calendar.schedule_date = '2026-12-11';
  assert.equal((await evidence.output(batch)).batch.date, '2026-12-11');
  await record({ supersedes_id: first.id, revision: 1, quantity: 6, reason: 'Recount' }, true);
  await assert.rejects(record({ supersedes_id: first.id, revision: 1, quantity: 7, reason: 'Second recount' }, true), { status: 409 });
  const corrected = await evidence.output(batch);
  assert.equal(corrected.remaining, 12);
  assert.equal(corrected.history.find(row => row.id === first.id).quantity, 8);
  assert.equal(calendar.tasks.batchHijnx[0].checklist, undefined);
  await transition('16:00', 'finish', alex);
  await transition('16:00', 'finish', sam, undefined, 2);
  assert.equal((await labor.report({ from: date })).totals.batch[0].active_ms, 7200000);
  calendar.tasks.batchHijnx[0].units = '22';
  assert.equal((await evidence.output(batch)).remaining, null);
});

test('linked detail is one legacy log and remains separate from three production hours', async t => {
  const { db, labor, evidence, batch, date, transition, timer } = await fixture(t);
  const session = await transition('15:00', 'start', null, batch);
  const id = await timer(session, '15:30', '16:30', 3600);
  await transition('18:00', 'finish', session);
  const report = await evidence.details({ from: date });
  assert.equal(report.entries[0].log_id, id);
  assert.equal(report.entries[0].status, 'attributed');
  assert.deepEqual(report.taskTotals, [['Packaging', 3600000]]);
  assert.equal(report.standalone[0].active_ms, 3600000);
  assert.equal((await labor.report({ from: date })).totals.employee[0].active_ms, 10800000);
  assert.deepEqual(db.prepare('SELECT quantity FROM time_logs ORDER BY id').all().map(row => row.quantity), [42, 12]);
  const before = await evidence.reviewedBatchAttributions(batch);
  assert.equal(before[0].reviewed, false);
  assert.deepEqual(before[0].allocations, []);
  const entry = report.entries[0];
  await evidence.reviewLink(id, { request_id: randomUUID(), snapshot: entry.snapshot,
    decision: 'confirm', reason: 'Reviewed production interval', sessions: entry.candidates.map(candidate => ({ id: candidate.id })) });
  const reviewed = await evidence.reviewedBatchAttributions(batch);
  assert.equal(reviewed[0].reviewed, true);
  assert.equal(reviewed[0].allocations[0].active_ms, 3600000);
});

test('crossing and competing task timers require an explicit review and leave original quantities intact', async t => {
  const { db, evidence, batch, next, date, transition, timer } = await fixture(t);
  const first = await transition('15:00', 'start', null, batch);
  const id = await timer(first, '15:30', '16:30', 3600);
  const other = await timer(first, '15:45', '16:00', 900);
  const second = await transition('16:00', 'switch', first, next);
  await transition('17:00', 'finish', second);
  const get = async log => (await evidence.details({ from: date })).entries.find(row => row.log_id === log);
  let crossing = await get(id);
  assert.equal(crossing.crossed, true);
  assert.deepEqual(crossing.overlaps, [other]);
  const confirm = entry => evidence.reviewLink(id, { request_id: randomUUID(), snapshot: entry.snapshot,
    decision: 'confirm', reason: 'Verified both intervals', sessions: entry.candidates.map(candidate => ({ id: candidate.id })) });
  await assert.rejects(confirm(crossing), { status: 409 });
  await evidence.reviewLink(other, { request_id: randomUUID(), snapshot: (await get(other)).snapshot,
    decision: 'exclude', reason: 'Competing timer excluded from attribution' });
  crossing = await get(id);
  await confirm(crossing);
  const accepted = await get(id);
  assert.deepEqual(accepted.allocations.map(row => row.active_ms), [1800000, 1800000]);
  const reviewed = await evidence.reviewedBatchAttributions(batch);
  assert.equal(reviewed.find(row=>row.logId===id).reviewed,true);
  assert.equal(reviewed.some(row=>row.logId===other),false);
  await assert.rejects(confirm(crossing), { status: 409 });
  assert.deepEqual((await evidence.details({ from: date })).taskTotals, [['Packaging', 3600000]]);
  assert.deepEqual(db.prepare('SELECT quantity FROM time_logs ORDER BY id').all().map(row => row.quantity), [42, 12, 12]);
  db.prepare('UPDATE time_logs SET quantity=13 WHERE id=?').run(id);
  assert.equal((await get(id)).status, 'review');
});
