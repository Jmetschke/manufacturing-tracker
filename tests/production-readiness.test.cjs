const { test } = require('node:test');
const assert = require('node:assert/strict');
const { DatabaseSync } = require('node:sqlite');
const { randomUUID } = require('node:crypto');
const create = require('../server/production-readiness');

function fixture(t) {
  const db = new DatabaseSync(':memory:');
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE items(id INTEGER PRIMARY KEY,name TEXT,production_company TEXT,common_name TEXT,distru_name TEXT,
      alternate_names TEXT,batch_size REAL,master_source_file TEXT);
    CREATE TABLE tasks(id INTEGER PRIMARY KEY,name TEXT,seconds_per_unit_alert_level REAL);
    CREATE TABLE item_task_assignments(item_id INTEGER,task_id INTEGER);
    CREATE TABLE item_metrc_names(item_id INTEGER,metrc_name TEXT);
    CREATE TABLE task_average_references(task_name TEXT,average_seconds_per_unit REAL,entries INTEGER,
      total_quantity REAL,total_duration_seconds REAL,source_file_name TEXT,imported_at TEXT);
    CREATE TABLE time_logs(id INTEGER,item_id INTEGER,task_id INTEGER,employee TEXT,work_date TEXT,start_time TEXT,end_time TEXT,
      duration_seconds,quantity,concern_dismissed_at TEXT,concern_notes TEXT);
    CREATE TABLE employee_choices(id INTEGER,name TEXT);
    CREATE TABLE employee_name_aliases(employee_id INTEGER,name TEXT);
    CREATE TABLE production_task_links(log_id INTEGER,employee_id INTEGER,session_id TEXT);
    CREATE TABLE production_labor_sessions(id TEXT,item_id INTEGER,batch_id TEXT,active_ms INTEGER,started_at TEXT,status TEXT,review_status TEXT);
    CREATE TABLE production_output_events(id TEXT,item_id INTEGER,kind TEXT,basis TEXT,batch_id TEXT,recorded_at TEXT,supersedes_id TEXT);
    INSERT INTO items VALUES (1,'=Alpha','Hijnx','Shared',NULL,'Recorded alpha',20,'master.csv'),
      (2,'Family','Hijnx','Shared',NULL,NULL,NULL,NULL),(3,'Another','Snackbar',NULL,NULL,NULL,NULL,NULL),
      (4,'Swag',NULL,NULL,NULL,NULL,NULL,NULL),(5,'No requirements','Hijnx',NULL,NULL,NULL,NULL,NULL),
      (6,'Micro Dots (50-piece packs)','Hijnx',NULL,NULL,NULL,100,NULL);
    INSERT INTO item_metrc_names VALUES (1,'METRC Alpha');
    INSERT INTO tasks VALUES (1,'Packaging',20),(2,'Counting (5''s)',0),(3,'Duplicate',0),(4,'duplicate',0),(5,'Assigned only',0);
    INSERT INTO item_task_assignments VALUES (1,1),(1,2),(6,5),(6,404);
    INSERT INTO task_average_references VALUES ('Packaging',7,12,60,420,'references.pdf','2026-06-01'),
      (' PACKAGING ',8,0,0,0,'second.pdf','2026-07-01');
    INSERT INTO employee_choices VALUES (1,'Alex'),(2,'Sam');
    INSERT INTO employee_name_aliases VALUES (1,'Legacy'),(2,'Legacy');
    INSERT INTO production_labor_sessions VALUES ('sess',1,'batch',10800000,'2026-06-01T15:00:00.000Z','finished','none');
    INSERT INTO production_output_events VALUES ('plan',1,'plan','retail unit','batch','2026-06-01',NULL);
    INSERT INTO time_logs VALUES
      (1,1,1,'Alex','2026-06-01','2026-06-01 15:00:00','2026-06-01 16:00:00',100,10,NULL,NULL),
      (2,1,1,'Alex','2026-06-01','2026-06-01 15:30:00','2026-06-01 16:30:00',200,5,NULL,NULL),
      (3,1,1,'Sam','2025-05-01','2025-05-01 01:00:00','2025-05-01 02:00:00',40,10,'2026-06-01','Reviewed'),
      (4,1,1,'Legacy','2026-06-01','2026-06-01 13:00:00','2026-06-01 14:00:00',100,NULL,NULL,NULL),
      (5,1,1,'Sam','2026-06-01','2026-06-01 17:00:00','2026-06-01 18:00:00',-5,0,NULL,NULL),
      (6,1,1,'Sam','2026-06-01','2026-06-01 19:00:00',NULL,NULL,NULL,NULL,NULL),
      (7,2,1,'Sam','2026-06-01','2026-06-01 15:00:00','2026-06-01 16:00:00',60,10,NULL,NULL),
      (8,3,1,'Sam','2026-06-02','2026-06-02 15:00:00','2026-06-02 16:00:00',300,30,NULL,NULL),
      (9,4,1,'Sam','2026-06-03','2026-06-03 15:00:00','2026-06-03 16:00:00',500,1,NULL,NULL),
      (10,999,999,'Sam','2026-06-04','2026-06-04 15:00:00','2026-06-04 16:00:00','oops',-1,NULL,NULL),
      (11,NULL,NULL,NULL,'bad',NULL,NULL,NULL,NULL,NULL,NULL),
      (12,1,1,'Sam','2026-06-01','2026-06-01 16:01:00','2026-06-01 16:30:00',50,5,NULL,NULL);
    INSERT INTO production_task_links VALUES (2,1,'sess'),(12,2,'sess');
    PRAGMA query_only = ON;`);
  let failQuery = false;
  const batch = randomUUID();
  const dependencies = {
    allSql: async (sql, values = []) => {
      assert.match(sql.trim(), /^(SELECT|WITH)/);
      if (failQuery) throw new Error('fixture query failed');
      return db.prepare(sql).all(...values);
    },
    calendarRows: async () => [{ tasks: JSON.stringify({ batchHijnx: [
      { item: '=Alpha', batch_id: batch, units: 20 },
      { item: 'Shared', units: '' }
    ], processingTasks: [
      { text: 'Duplicate', batch_id: batch, batch_task_id: randomUUID() },
      { text: 'Uncatalogued', batch_id: batch, batch_task_id: randomUUID() }
    ] }) }],
    batchAliases: { 'Ambiguous Alpha': 'Shared' },
    checklistRequirements: new Map([['=alpha', { packaging: ['Packaging'], counted: ["Counting (5's)"] }]]),
    checklistAliases: name => [name],
    rateGroups: [{ name: 'Existing pool', itemNames: ['=Alpha','Family'], taskNames: ['Packaging'] }],
    requireAdmin: (req, res) => req.admin || (res.status(403).json({ message: 'Admin required' }), false),
    clock: () => new Date('2026-12-10T22:00:00Z')
  };
  return { db, service: create(dependencies), offline: () => { failQuery = true; } };
}

test('read-only diagnostic aggregates weighted rates and counts review evidence without excluding it', async t => {
  const { db, service } = fixture(t);
  const before = db.prepare('SELECT * FROM time_logs ORDER BY id').all();
  const data = await service.inspect({ product: '=Alpha' });
  const product = data.products.find(x => x.id === 1);
  const pack = product.requirements.find(x => x.id === 1);
  assert.equal(pack.exact.records, 7);
  assert.equal(pack.exact.ended, 6);
  assert.equal(pack.exact.valid, 4);
  assert.equal(pack.exact.secondsPerUnit, 390 / 30);
  assert.equal(pack.exact.unitsPerHour, 30 / 390 * 3600);
  assert.equal(pack.exact.first, '2025-05-01');
  assert.equal(pack.exact.last, '2026-06-01');
  assert.equal(pack.exact.awaiting_quantity, 1);
  assert.equal(pack.exact.nonpositive_quantity, 1);
  assert.equal(pack.exact.invalid_duration, 2);
  assert.equal(pack.exact.threshold, 1);
  assert.ok(pack.exact.flagged >= 1);
  assert.equal(pack.exact.reviewed, 1);
  assert.equal(pack.exact.test_records, 1);
  assert.equal(pack.exact.overlap, 1);
  assert.equal(pack.exact.ambiguous_employee, 1);
  assert.equal(pack.exact.shared_quantity, 2);
  assert.equal(pack.family[0].secondsPerUnit, 450 / 40);
  assert.ok(pack.taskWide.products.includes('Another'));
  assert.ok(!pack.taskWide.products.includes('Swag'));
  assert.ok(pack.references.some(ref => ref.source_file_name === 'references.pdf'));
  assert.match(pack.warnings.join(' '), /Conflicting imported/);
  assert.equal(product.actual.active_ms, 10800000);
  assert.equal(product.output.targetBases[0].basis, 'retail unit');
  assert.equal(pack.historicalBasis, 'Unconfirmed');
  assert.equal(product.batchBasis, 'Unconfirmed');
  assert.ok(data.integrity.orphanRecords >= 2);
  assert.equal(data.integrity.orphanAssignments, 1);
  assert.deepEqual(db.prepare('SELECT * FROM time_logs ORDER BY id').all(), before);
});

test('mapping, nonproduction, filtering, spreadsheet-safe CSV and errors', async t => {
  const { service, offline } = fixture(t);
  const data = await service.inspect({ product: '=Alpha' });
  const product = data.products[0];
  assert.ok(product.productMapping);
  const missing = product.requirements.find(x => x.name === 'Uncatalogued');
  const duplicate = product.requirements.find(x => x.name === 'Duplicate');
  assert.equal(missing.exact.secondsPerUnit, null);
  assert.match(duplicate.mapping.join(' '), /Multiple task IDs/);
  const unresolved = await service.inspect({ scope: 'Unresolved calendar product', product: 'Shared' });
  assert.equal(unresolved.products[0].candidates.length, 2);
  const noRequirement = await service.inspect({ product: 'No requirements' });
  assert.ok(noRequirement.products[0].incomplete);
  const dots = await service.inspect({ product: 'Micro Dots (50-piece packs)' });
  assert.match(dots.products[0].requirements.find(x => x.id === 5).mapping.join(' '), /absent from the configured calendar/);
  assert.match(dots.products[0].requirements.find(x => x.name === 'Popping').mapping.join(' '), /absent from assignments/);
  const swag = await service.inspect({ scope: 'Nonproduction' });
  assert.equal(swag.products[0].name, 'Swag');
  assert.equal(swag.summary['Manufacturing products'], 5);
  const filtered = await service.inspect({ product: '=Alpha', phase: 'Packaging', task: 'Packaging', issue: 'alternative', from: '2026-06-01', to: '2026-06-01' });
  assert.equal(filtered.products[0].requirements.length, 1);
  assert.equal(filtered.products[0].requirements[0].exact.secondsPerUnit, 350 / 20);
  const csv = await service.inspect({ product: '=Alpha', task: 'Packaging' }, true);
  assert.match(csv, /"\x27=Alpha"/);
  assert.match(csv, /"Seconds per recorded unit"/);
  assert.doesNotMatch(csv, /Alex|Sam|Legacy/);
  await assert.rejects(service.inspect({ from: '2026-02-30' }), { status: 400 });
  offline();
  await assert.rejects(service.inspect(), /fixture query failed/);
});

test('both diagnostic routes require an administrator before any query and return errors without empty counts', async t => {
  const { service, offline } = fixture(t);
  const routes = new Map();
  service.register({ get: (path, handler) => routes.set(path, handler) });
  const call = async (path, admin, query = {}) => {
    const res = { code: 200, headers: {},
      status(code) { this.code = code; return this; },
      set(name, value) { this.headers[name] = value; return this; },
      json(value) { this.body = value; return this; },
      attachment(name) { this.filename = name; return this; },
      type(name) { this.contentType = name; return this; },
      send(value) { this.body = value; return this; } };
    await routes.get(path)({ admin, query }, res);
    return res;
  };
  const path = '/admin/production-readiness';
  assert.equal((await call(path, false)).code, 403);
  assert.equal((await call(path + '.csv', false)).code, 403);
  assert.equal((await call(path + '.csv', true)).filename, 'production-data-readiness.csv');
  assert.equal((await call(path, true, { from: 'wrong' })).code, 400);
  offline();
  const failed = await call(path, true);
  assert.equal(failed.code, 500);
  assert.equal(failed.body.summary, undefined);
  assert.equal(failed.body.message, 'A data source could not be read. Historical coverage is unavailable.');
  assert.equal((await call(path, false)).code, 403);
});
