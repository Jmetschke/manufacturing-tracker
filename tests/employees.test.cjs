const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const createEmployees = require('../server/employees');

test('employee choices persist deletion, allow reactivation, and leave history intact', async () => {
  const db = new DatabaseSync(':memory:');
  const service = createEmployees({
    runSql: async (sql, args = []) => db.prepare(sql).run(...args),
    allSql: async (sql, args = []) => db.prepare(sql).all(...args)
  });
  try {
    await service.initialize();
    assert.equal((await service.list()).length, 16);
    db.exec("CREATE TABLE time_logs(employee TEXT); INSERT INTO time_logs VALUES ('Wayne')");
    const wayne = (await service.list()).find(row => row.name === 'Wayne');
    await service.remove(wayne.id);
    await service.initialize();
    assert.equal((await service.list()).some(row => row.name === 'Wayne'), false);
    assert.equal(db.prepare('SELECT employee FROM time_logs').get().employee, 'Wayne');
    await assert.rejects(service.add(' wayne '), { status: 409 });
    await service.reactivate(wayne.id);
    assert.equal((await service.list()).find(row => row.name === 'Wayne').id, wayne.id);
    assert.equal((await service.list()).filter(row => row.name.toLowerCase() === 'wayne').length, 1);
    await service.add('  New   Person  ');
    await service.add('new person');
    assert.equal((await service.list()).filter(row => row.name === 'New Person').length, 1);
    await service.add("O'Brien");
    assert.ok((await service.list()).some(row => row.name === "O'Brien"));
    for (const value of ['', '   ', null, 22, 'x'.repeat(101)]) {
      await assert.rejects(service.add(value), { status: 400 });
    }
    await assert.rejects(service.remove('bad'), { status: 400 });
    for (const row of await service.list()) await service.remove(row.id);
    await service.initialize();
    assert.equal((await service.list()).length, 0);
  } finally { db.close(); }
});
test('renaming persists across restart, prevents duplicate names, and keeps historical entries', async () => {
  const db = new DatabaseSync(':memory:');
  const service = createEmployees({
    runSql: async (sql, args = []) => db.prepare(sql).run(...args),
    allSql: async (sql, args = []) => db.prepare(sql).all(...args),
    withTransaction: async fn => { db.exec('BEGIN'); try { await fn(db); db.exec('COMMIT'); } catch (error) { db.exec('ROLLBACK'); throw error; } }
  });
  try {
    await service.initialize();
    db.exec("CREATE TABLE time_logs(employee TEXT); INSERT INTO time_logs VALUES ('Wayne')");
    const original = (await service.list()).find(row => row.name === 'Wayne');
    await service.rename(original.id, ' Wayne  Smith ');
    await service.initialize();
    let rows = await service.list();
    assert.equal(rows.some(row => row.name === 'Wayne'), false);
    const renamed = rows.find(row => row.name === 'Wayne Smith');
    assert.equal(renamed.id, original.id);
    await assert.rejects(service.add("Wayne"), { status: 409 });
    assert.equal(db.prepare('SELECT employee FROM time_logs').get().employee, 'Wayne');
    await assert.rejects(service.rename(renamed.id, 'Jenny'), { status: 409 });
    assert.ok((await service.list()).some(row => row.id === renamed.id));
    const jenny = rows.find(row => row.name === "Jenny");
    await service.remove(jenny.id);
    await assert.rejects(service.rename(renamed.id, "Jenny"), { status: 409 });
    await service.reactivate(jenny.id);
    await service.rename(renamed.id, 'WAYNE SMITH');
    assert.equal((await service.list()).find(row => row.id === renamed.id).name, 'WAYNE SMITH');
    await service.rename(renamed.id, 'Wayne');
    assert.equal((await service.list()).find(row => row.id === original.id).name, 'Wayne');
    await assert.rejects(service.rename(999999, 'Missing'), { status: 404 });
    for (const name of ['', '  ', 'x'.repeat(101), null]) await assert.rejects(service.rename(original.id, name), { status: 400 });
  } finally { db.close(); }
});

test('pre-existing inactive names are not mapped to another identity', async () => {
  const db = new DatabaseSync(':memory:');
  try {
    db.exec(`CREATE TABLE employee_choices(id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL COLLATE NOCASE UNIQUE, active INTEGER NOT NULL DEFAULT 1);
      INSERT INTO employee_choices VALUES (40, 'Legacy Name', 0), (41, 'Similar Name', 1);
      CREATE TABLE time_logs(id INTEGER PRIMARY KEY, employee TEXT);
      INSERT INTO time_logs VALUES (1, 'Legacy Name');`);
    const service = createEmployees({
      runSql: async (sql, args = []) => db.prepare(sql).run(...args),
      allSql: async (sql, args = []) => db.prepare(sql).all(...args)
    });
    await service.initialize();
    assert.deepEqual((await service.list(true)).filter(row => row.id >= 40 && row.id <= 41).map(row => [row.id, row.active]), [[41, 1], [40, 0]]);
    assert.equal(db.prepare('SELECT COUNT(*) AS count FROM employee_name_aliases').get().count, 0);
    assert.equal(db.prepare('SELECT employee FROM time_logs').get().employee, 'Legacy Name');
  } finally { db.close(); }
});
