const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const { mkdtempSync, rmSync } = require('node:fs');
const { tmpdir } = require('node:os');
const { join } = require('node:path');
const create = require('../server/production-labor');
const { centralMidnight } = create;

async function fixture(t, path = ':memory:') {
  let db = new DatabaseSync(path);
  t.after(() => db.close());
  db.exec(`CREATE TABLE employee_choices (id INTEGER PRIMARY KEY, name TEXT, active INTEGER);
    INSERT INTO employee_choices VALUES (1,'Alex',1),(2,'James',1);
    CREATE TABLE items (id INTEGER PRIMARY KEY,name TEXT);
    INSERT INTO items VALUES (1,'Alpha'),(2,'Beta');
    CREATE TABLE time_logs(id INTEGER PRIMARY KEY,employee TEXT,duration_seconds INTEGER);
    INSERT INTO time_logs VALUES (1,'Alex',3600)`);
  let time = new Date('2026-12-09T15:00:00.000Z');
  const batchA = randomUUID(), batchB = randomUUID();
  const calendar = { schedule_date: '2026-12-07', tasks: { batchHijnx: [
    { batch_id: batchA, item: 'Alpha', units: '22', metrc_number: 'ABC' },
    { batch_id: batchB, item: 'Alpha', units: '37' }
  ] } };
  const runSql = async (sql, args = []) => db.prepare(sql).run(...args);
  let pending = Promise.resolve();
  const dependencies = {
    runSql, getSql: async (sql, args = []) => db.prepare(sql).get(...args),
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
    parseCalendar: value => value, calendarRows: async () => [calendar], clock: () => time
  };
  const service = create(dependencies);
  await service.initialize();
  const command = (action, active, fields = {}) => ({
    action, employee_id: 1, session_id: active?.id, revision: active?.revision, request_id: randomUUID(), ...fields
  });
  return { db, service, batchA, batchB, calendar, command, setTime: date => { time = new Date(date); },
    reopen: async () => {
      db.close();
      db = new DatabaseSync(path);
      const recovered = create(dependencies);
      await recovered.initialize();
      return { db, service: recovered };
    } };
}

test('pause, resume, paused switch, same-product batch switch, concurrent start and replay', async t => {
  const { db, service, batchA, batchB, calendar, command, setTime } = await fixture(t);
  const { batches } = await service.choices();
  assert.deepEqual(batches.map(b => [b.id, b.status]), [[batchA, 'Outstanding'], [batchB, 'Outstanding']]);
  const first = command('start', null, { item_id: 1, batch_id: batchA });
  const [initial, replay] = await Promise.all([service.transition(first), service.transition(first)]);
  assert.equal(initial.session.id, replay.session.id);
  await assert.rejects(service.transition({ ...first, item_id: 2 }), { status: 409 });
  await assert.rejects(service.transition(command('start', null, { item_id: 1 })), { status: 409 });
  const concurrent = await service.transition(command('start', null, { employee_id: 2, item_id: 1, batch_id: batchA }));
  assert.equal(concurrent.session.batch_id, initial.session.batch_id);
  assert.throws(() => db.exec(`INSERT INTO production_labor_sessions (id,employee_id,employee_name,item_id,item_name,started_at,status,source,created_at,updated_at)
    VALUES ('invalid',1,'Alex',1,'Alpha','x','paused','timer','x','x')`), /UNIQUE/);
  setTime('2026-12-09T16:00:00Z');
  calendar.schedule_date = '2026-12-09';
  const { session: paused1 } = await service.transition(command('pause', initial.session));
  assert.equal(paused1.active_ms, 3600000);
  setTime('2026-12-09T16:15:00Z');
  const { session: resumed } = await service.transition(command('resume', paused1));
  assert.equal(resumed.paused_ms, 900000);
  setTime('2026-12-09T17:15:00Z');
  const { session: paused2 } = await service.transition(command('pause', resumed));
  setTime('2026-12-09T17:30:00Z');
  await assert.rejects(service.transition(command('switch', paused2, { item_id: 1, batch_id: randomUUID() })), { status: 409 });
  assert.equal(db.prepare('SELECT status FROM production_labor_sessions WHERE id = ?').get(paused2.id).status, 'paused');
  const switchRequest = command('switch', paused2, { item_id: 1, batch_id: batchB });
  const { session: switched } = await service.transition(switchRequest);
  assert.equal((await service.transition(switchRequest)).session.id, switched.id);
  const finished = db.prepare('SELECT * FROM production_labor_sessions WHERE id = ?').get(initial.session.id);
  assert.deepEqual([finished.active_ms, finished.paused_ms, finished.finished_at, finished.batch_id],
    [7200000, 1800000, switched.started_at, batchA]);
  assert.equal(JSON.parse(finished.batch_snapshot).date, '2026-12-07');
  assert.equal(JSON.parse(switched.batch_snapshot).date, '2026-12-09');
  setTime('2026-12-09T18:30:00Z');
  await service.transition(command('switch', switched, { item_id: 2 }));
  const unlinked = db.prepare("SELECT * FROM production_labor_sessions WHERE item_id = 2").get();
  assert.equal(unlinked.batch_id, null);
  const result = await service.report({ from: '2026-12-09', to: '2026-12-09' });
  assert.equal(result.totals.employee.find(row => row.id === 1).active_ms, 3 * 3600000);
  assert.equal(result.totals.employee.length, 1);
  assert.deepEqual({ ...db.prepare('SELECT employee,duration_seconds FROM time_logs').get() }, { employee: 'Alex', duration_seconds: 3600 });
});

test('Central workday splits overnight labor and exact pauses across DST', async t => {
  const { service, command, setTime } = await fixture(t);
  assert.equal(centralMidnight('2026-03-08'), '2026-03-08T06:00:00.000Z');
  assert.equal(centralMidnight('2026-03-09'), '2026-03-09T05:00:00.000Z');
  assert.equal(centralMidnight('2026-11-01'), '2026-11-01T05:00:00.000Z');
  assert.equal(centralMidnight('2026-11-02'), '2026-11-02T06:00:00.000Z');
  setTime('2026-03-08T05:00:00Z');
  const { session } = await service.transition(command('start', null, { item_id: 1 }));
  setTime('2026-03-08T05:30:00Z');
  const { session: paused } = await service.transition(command('pause', session));
  setTime('2026-03-08T06:30:00Z');
  const { session: resumed } = await service.transition(command('resume', paused));
  setTime('2026-03-08T09:30:00Z');
  assert.equal((await service.transition(command('finish', resumed))).session, null);
  assert.equal((await service.report({ from: '2026-03-07' })).totals.employee[0].active_ms, 1800000);
  assert.equal((await service.report({ from: '2026-03-08' })).totals.employee[0].active_ms, 10800000);
});

test('overlapping correction is recorded for review, original data preserved, and nonoverlapping correction finalizes', async t => {
  const { db, service, command, setTime } = await fixture(t);
  const { session: a } = await service.transition(command('start', null, { item_id: 1 }));
  setTime('2026-12-09T16:00:00Z');
  const { session: b } = await service.transition(command('switch', a, { item_id: 2 }));
  setTime('2026-12-09T17:00:00Z');
  await service.transition(command('finish', b));
  const body = { revision: 2, started_at: a.started_at, finished_at: '2026-12-09T16:30:00.000Z',
    reason: 'Review overlap', request_id: randomUUID() };
  const pending = await service.correct(a.id, body);
  assert.equal(pending.review_status, 'pending');
  assert.equal(pending.finished_at, b.started_at);
  assert.equal((await service.correct(a.id, body)).revision, pending.revision);
  assert.equal((await service.report({ from: '2026-12-09' })).totals.employee[0].active_ms, 3600000);
  const corrected = await service.correct(a.id, { ...body, revision: pending.revision, started_at: '2026-12-09T15:15:00.000Z',
    finished_at: b.started_at, request_id: randomUUID() });
  assert.equal(corrected.active_ms, 2700000);
  assert.equal(corrected.review_status, 'corrected');
  const events = db.prepare("SELECT action,details FROM production_activity_events WHERE action LIKE 'correction%' ORDER BY id").all();
  assert.deepEqual(events.map(event => event.action), ['correction_review', 'correction']);
  assert.equal(JSON.parse(events[1].details).prior.started_at, a.started_at);
});

test('optional phase boundaries persist and exclude paused time', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'production-phase-'));
  const { reopen, command, setTime, service: initial } = await fixture(t, join(directory, 'test.sqlite'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  let service = initial;
  const step = async (time, action, session, fields) => {
    setTime('2026-12-09T' + time + ':00Z');
    return (await service.transition(command(action, session, fields))).session;
  };
  let active = await step('15:00', 'start', null, { item_id: 1 });
  assert.equal(active.phase, null);
  active = await step('15:30', 'phase', active, { phase: 'cooking' });
  active = await step('16:30', 'pause', active);
  active = await step('17:00', 'phase', active, { phase: 'processing' });
  active = await step('17:30', 'resume', active);
  active = await step('18:00', 'phase', active, { phase: 'packaging' });
  const recovered = await reopen();
  service = recovered.service;
  const { db } = recovered;
  const persisted = db.prepare('SELECT phase FROM production_labor_sessions WHERE id = ?').get(active.id);
  assert.equal(persisted.phase, 'packaging');
  await step('18:30', 'finish', active);
  const { totals } = await service.report({ from: '2026-12-09' });
  assert.deepEqual(Object.fromEntries(totals.phase.map(row => [row.id, row.active_ms])), {
    unclassified: 1800000, cooking: 3600000, processing: 1800000, packaging: 1800000
  });
  assert.equal(totals.employee[0].active_ms, 9000000);
  assert.equal(totals.workday[0].active_ms, 9000000);
  assert.equal(db.prepare("SELECT COUNT(*) AS count FROM production_activity_events WHERE action = 'phase'").get().count, 3);
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM production_labor_sessions').get().count, 1);
});

test('Phase 12 fixture A: simultaneous employees sum finalized person-hours and preserve provisional eligibility',async t=>{
  const {db,service,batchA,command,setTime}=await fixture(t);
  db.exec("INSERT INTO employee_choices VALUES(3,'Sam',1),(4,'Lee',1)");
  const workers=await Promise.all([1,2,3].map(employee_id=>service.transition(command('start',null,{employee_id,item_id:1,batch_id:batchA,phase:'cooking'}))));
  setTime('2026-12-09T17:00:00.000Z');
  assert.equal((await service.batchActual(batchA,1)).provisional,6*3600000);
  await Promise.all(workers.map(({session},index)=>service.transition(command('finish',session,{employee_id:index+1}))));
  const result=await service.batchActual(batchA,1);
  assert.equal(result.finalized,6*3600000);
  assert.equal(result.provisional,null);
  assert.equal((await service.batchPhaseActual(batchA)).cooking,6*3600000);
  db.prepare("UPDATE production_labor_sessions SET review_status='pending' WHERE employee_id=3").run();
  assert.equal((await service.batchActual(batchA,1)).finalized,4*3600000);
});

test('operations activity separates running and paused labor from the finalized workday and detailed timing', async t => {
  const { service, command, setTime } = await fixture(t);
  const first = (await service.transition(command('start', null, {item_id: 1}))).session;
  await service.transition(command('start', null, {employee_id: 2, item_id: 2}));
  setTime('2026-12-09T15:30:00Z');
  const paused = (await service.transition(command('pause', first))).session;
  setTime('2026-12-09T16:00:00Z');
  let overview = await service.operationsActivity('2026-12-09');
  assert.equal(overview.activeCount, 2);
  assert.equal(overview.finalizedMs, 0);
  assert.equal(overview.sessions.find(row => row.status === 'paused').activeMs, 1800000);
  assert.equal(overview.sessions.find(row => row.status === 'running').activeMs, 3600000);
  await service.transition(command('finish', paused));
  overview = await service.operationsActivity('2026-12-09');
  assert.equal(overview.activeCount, 1);
  assert.equal(overview.finalizedMs, 1800000);
});

test('correction local times resolve overnight and require a choice in the repeated DST hour',()=>{
  const {correctionTimestamp}=require('../server/production-labor');
  const unchanged='2026-11-01T07:30:00.234Z';
  assert.equal(correctionTimestamp(unchanged),unchanged);
  assert.equal(correctionTimestamp(null,{date:'2026-12-09',time:'23:45'}),'2026-12-10T05:45:00.000Z');
  assert.throws(()=>correctionTimestamp(null,{date:'2026-03-08',time:'02:30'}),/does not exist/);
  assert.throws(()=>correctionTimestamp(null,{date:'2026-11-01',time:'01:30'}),/occurs twice/);
  assert.equal(correctionTimestamp(null,{date:'2026-11-01',time:'01:30',occurrence:'first'}),'2026-11-01T06:30:00.000Z');
  assert.equal(correctionTimestamp(null,{date:'2026-11-01',time:'01:30',occurrence:'second'}),'2026-11-01T07:30:00.000Z');
});
