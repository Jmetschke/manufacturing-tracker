const assert = require('node:assert/strict');
const { spawn } = require('node:child_process');
const { once } = require('node:events');
const { mkdtemp, rm } = require('node:fs/promises');
const net = require('node:net');
const os = require('node:os');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const baseline = process.env.STAGE6_BASELINE_DIR;
const candidate = path.resolve(__dirname, '../..');
const order = {
  date_ordered: '2026-12-01', expected_delivery_date: '2026-12-02',
  item_name: 'Synthetic receiving fixture', item_supplier: 'Synthetic supplier',
  department: 'Production', package_qty: 3, units_per_package: 12
};
const receipt = { received_date: '2026-12-02', received_time: '09:30',
  received_location: 'Synthetic receiving shelf', received_notes: 'One damaged carton',
  units_per_package: 11 };

async function start(root, database) {
  const socket = net.createServer().listen(0, '127.0.0.1');
  await once(socket, 'listening');
  const port = socket.address().port;
  await new Promise(resolve => socket.close(resolve));
  const child = spawn(process.execPath, ['server.js'], {
    cwd: root,
    env: { PATH: process.env.PATH, NODE_PATH: path.join(candidate, 'node_modules'),
      PORT: String(port), ACCESS_CODE: 'synthetic-receiver', ADMIN_ACCESS_CODE: 'synthetic-admin',
      ACCESS_SESSION_SECRET: 'synthetic-verification-only', TURSO_DATABASE_URL: 'file:' + database,
      TURSO_DATABASE_TOKEN: 'synthetic-local-only' },
    stdio: ['ignore', 'ignore', 'pipe']
  });
  let diagnostics = '';
  child.stderr.on('data', chunk => { diagnostics += chunk; });
  async function stop() {
    if (child.exitCode === null && child.signalCode === null) {
      const exited = once(child, 'exit');
      child.kill();
      await exited;
    }
  }
  const base = 'http://127.0.0.1:' + port;
  const started = performance.now();
  try {
    while (!await fetch(base + '/app-version').then(r => r.ok, () => false)) {
      if (child.exitCode !== null || performance.now() - started > 10000) throw Error(diagnostics);
      await new Promise(resolve => setTimeout(resolve, 30));
    }
    const startupMs = performance.now() - started;
    const auth = await fetch(base + '/access', { method: 'POST',
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ code: 'synthetic-admin' }) });
    assert.equal(auth.status, 200);
    const cookie = auth.headers.get('set-cookie').split(';')[0];
    return { stop, startupMs, baseURL: base, request: (url, method = 'GET', data, contentType = 'application/json') => fetch(base + url, {
      method, headers: { Cookie: cookie, 'Content-Type': contentType },
      body: data === undefined || Buffer.isBuffer(data) ? data : JSON.stringify(data)
    }) };
  } catch (error) {
    await stop();
    throw error;
  }
}

function readDb(database, callback) {
  const db = new DatabaseSync(database, { readOnly: true, timeout: 5000 });
  try { return callback(db); } finally { db.close(); }
}

const rows = (database, table) => readDb(database, db =>
  db.prepare('SELECT * FROM ' + table + ' ORDER BY rowid').all());
const stable = record => Object.fromEntries(Object.entries(record).filter(([key]) => !key.endsWith('_at')));

async function transactions(root, database) {
  let app = await start(root, database);
  const observed = [];
  const unrelatedTables = readDb(database, db => db.prepare(
    `SELECT name FROM sqlite_schema WHERE type='table'
     AND (name GLOB 'bulk_*' OR name GLOB 'package_*' OR name = 'metrc_packages')`
  ).all().map(row => row.name));
  const unrelated = () => unrelatedTables.map(table => rows(database, table));
  const original = unrelated();
  async function step(url, method, payload, expected) {
    const response = await app.request(url, method, payload);
    assert.equal(response.status, expected, await response.text());
    assert.deepEqual(unrelated(), original);
    observed.push([method, url, expected, rows(database, 'ordered_items').map(stable)]);
  }
  async function call(url, method, payload, expected = 200) {
    const response = await app.request(url, method, payload);
    const body = await response.text();
    assert.equal(response.status, expected, body);
    return JSON.parse(body);
  }
  try {
    await step('/ordered-items', 'POST', order, 201);
    const [created] = rows(database, 'ordered_items');
    assert.equal(created.package_qty, 3);
    assert.equal(created.received_date, null);
    const url = '/ordered-items/' + created.id;
    await step(url, 'PUT', order, 200);
    assert.equal(rows(database, 'ordered_items')[0].units_per_package, 12);
    await step(url + '/receive', 'PUT', { ...receipt, received_time: '25:00' }, 400);
    assert.deepEqual(observed.at(-1)[3], observed.at(-2)[3]);
    await step(url + '/receive', 'PUT', receipt, 200);
    const received = rows(database, 'ordered_items')[0];
    assert.equal(received.received_location, receipt.received_location);
    assert.equal(received.package_qty * received.units_per_package, 33);
    await step(url + '/receive', 'PUT', receipt, 200);
    assert.deepEqual(observed.at(-1)[3], observed.at(-2)[3]);
    const delivery = await call('/delivery-assignments/card', 'POST', {
      date: '2026-12-02', driver: 'Synthetic driver', van: 'Fixture van',
      departureTime: '08:00', stops: [{ name: 'Fixture store', time: '09:00' }]
    });
    const revised = await call('/delivery-assignments/card', 'POST', {
      ...delivery, date: '2026-12-03', swag: true, departureTime: '10:00'
    });
    await call('/delivery-assignments/card', 'POST', delivery, 409);
    assert.equal(rows(database, 'delivery_assignments').length, 1);
    assert.equal(revised.revision, delivery.revision + 1);
    await app.stop();
    app = await start(root, database);
    assert.equal((await (await app.request('/ordered-items')).json())[0].received_notes, receipt.received_notes);
    const { assignments } = await call('/delivery-assignments');
    assert.deepEqual(assignments, [revised]);
    const deliveryRows = rows(database, 'delivery_assignments').map(stable);
    observed.push(deliveryRows);
    await step(url + '/undo-receive', 'PUT', {}, 200);
    assert.equal(rows(database, 'ordered_items')[0].received_date, null);
    await step(url, 'DELETE', undefined, 200);
    assert.equal(rows(database, 'ordered_items').length, 0);
    await call('/bulk-inventory/location', 'POST', { name: 'Fixture shelf one' });
    await call('/bulk-inventory/location', 'POST', { name: 'Fixture shelf two' });
    const { locations } = await call('/bulk-inventory/catalog');
    const [source, target] = locations.filter(location => location.name.startsWith('Fixture shelf'));
    const definition = await call('/bulk-inventory/definition', 'POST', { name: 'Fixture ingredient' });
    const inventory = { definition_id: definition.id, batch_date: '2026-12-01', quantity: 5 };
    await call('/bulk-inventory/instances', 'POST', { ...inventory, location_id: source.id, notes: 'Sealed' });
    await call('/bulk-inventory/instances', 'POST', { ...inventory, location_id: target.id, notes: 'Opened' });
    const [sealed] = await call('/bulk-inventory/instances?keyword=Sealed');
    await call('/bulk-inventory/move', 'POST', { location_id: target.id, instances: [sealed] });
    await call('/bulk-inventory/move', 'POST', { location_id: source.id, instances: [sealed] }, 409);
    await app.stop();
    app = await start(root, database);
    const items = await call('/bulk-inventory/instances?definition=' + inventory.definition_id);
    assert.equal(items.length, 2);
    assert.deepEqual(items.map(item => item.location_id), [target.id, target.id]);
    assert.deepEqual(items.map(item => item.notes).sort(), ['Opened', 'Sealed']);
    assert.equal(items.find(item => item.notes === 'Sealed').id, sealed.id);
    assert.equal(rows(database, 'ordered_items').length, 0);
    assert.deepEqual(rows(database, 'delivery_assignments').map(stable), deliveryRows);
    for (const table of ['bulk_instances', 'bulk_movements']) observed.push(rows(database, table).map(stable));
  } finally {
    await app.stop();
  }
  return observed;
}

async function volume(root, database) {
  const app = await start(root, database);
  try {
    const db = new DatabaseSync(database, { timeout: 5000 });
    try {
      db.exec(`
        WITH RECURSIVE seed(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seed WHERE n<24000)
        INSERT INTO time_logs(employee, work_date, start_time, end_time, duration_seconds, quantity, notes)
        SELECT 'Synthetic '||(n%12), date('2026-12-15', '-'||(n%1095)||' days'),
          '09:00','09:10',600,120,'Synthetic time log' FROM seed;
        WITH RECURSIVE seed(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seed WHERE n<730)
        INSERT INTO schedule_days(schedule_date, tasks, updated_at)
        SELECT date('2026-12-15', '-'||n||' days'),
          '{"batchHijnx":[{"item":"Daytime Focus Micro Pump","units":"250"}]}',
          datetime('now') FROM seed;
        WITH RECURSIVE seed(n) AS (VALUES(1) UNION ALL SELECT n+1 FROM seed WHERE n<600)
        INSERT INTO ordered_items(date_ordered, expected_delivery_date, item_name,
          item_company, package_qty, units_per_package, item_supplier, department)
        SELECT '2026-12-01','2026-12-02','Synthetic order '||n,'Synthetic',3,12,'Fixture','Production'
        FROM seed;
      `);
    } finally { db.close(); }
    const routes = ['/admin/entries', '/admin/flagged-entries', '/admin/concern-entries',
      '/schedule?from=2026-12-01&to=2026-12-31', '/ordered-items',
      '/admin/outstanding-production?from=2026-12-01&to=2026-12-31',
      '/admin/production-capacity/dashboard?from=2026-12-01&to=2026-12-31',
      '/admin/production-labor?from=2026-12-01&to=2026-12-31',
      '/bulk-inventory/instances'];
    if (root === candidate) {
      for (const section of ['production', 'activity', 'capacity', 'publication']) {
        routes.push('/admin/operations-overview/' + section);
      }
    }
    async function measure(url) {
      const start = performance.now();
      const response = await app.request(url);
      const data = await response.text();
      assert.equal(response.status, 200, url + ': ' + data.slice(0, 100));
      if (url === '/admin/entries') assert.equal(JSON.parse(data).length, 24000);
      return { ms: Math.round(performance.now() - start), bytes: Buffer.byteLength(data) };
    }
    const timings = {};
    for (const url of routes) {
      const cold = await measure(url);
      const warm = [];
      for (let i = 0; i < 12; i++) warm.push((await measure(url)).ms);
      warm.sort((a, b) => a - b);
      timings[url] = { cold, medianMs: warm[5], p95Ms: warm[11] };
    }
    const started = performance.now();
    await Promise.all([
      ...Array.from({ length: 11 }, (_, index) => measure(routes[index % routes.length])),
      app.request('/ordered-items', 'POST', order).then(async response => {
        assert.equal(response.status, 201, await response.text());
      })
    ]);
    assert.equal(rows(database, 'ordered_items').length, 601);
    const concurrentMs = Math.round(performance.now() - started);
    return { startupMs: Math.round(app.startupMs), timingRecords: 24000, calendarDates: 730,
      orders: 600, timings, concurrentMs };
  } finally { await app.stop(); }
}

module.exports = { start, rows, stable };

if (require.main === module) (async () => {
  assert.ok(baseline, 'Set STAGE6_BASELINE_DIR to a local archive of the approved baseline.');
  const directory = await mkdtemp(path.join(os.tmpdir(), 'stage6-operations-'));
  try {
    const file = name => path.join(directory, name + '.sqlite');
    assert.deepEqual(await transactions(candidate, file('candidate')), await transactions(baseline, file('baseline')));
    console.log('Ordering, receiving, delivery and bulk inventory: baseline and candidate transaction results match.');
    console.log(JSON.stringify({ baseline: await volume(baseline, file('baseline-volume')),
      candidate: await volume(candidate, file('candidate-volume')) }, null, 2));
  } finally { await rm(directory, { recursive: true, force: true }); }
})().catch(error => { console.error(error); process.exitCode = 1; });
