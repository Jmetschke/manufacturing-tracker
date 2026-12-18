const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseDeliveryAssignments } = require('../server/delivery-assignments');

function row(name, date, departure, time, driver, van) {
  const cells = Array(21).fill('ignored');
  cells[0] = name;
  cells.splice(15, 5, date, departure, time, driver, van);
  return cells;
}

const header = row('STORE', 'DELIVERY DATE', 'PICK-UP TIME', 'DELIVERY TIME', 'DRIVERS', 'VAN');

test('delivery import discovers shifted and reordered headers after preceding rows', () => {
  const now = new Date('2026-12-07T15:00:00Z');
  const data = row('Synthetic Store', '2026-12-07', '7AM', '9AM', 'Driver A', 'Van 1');
  const shifted = cells => [...cells.slice(0, 9), 'MISSING UNITS', ...cells.slice(9)];
  const original = parseDeliveryAssignments([header, data], now);
  const updated = parseDeliveryAssignments([[], ['Workbook title'], shifted(header), shifted(data)], now);
  assert.deepEqual(updated, original);

  const reordered = parseDeliveryAssignments([
    ['A row preceding the header', '2026-12-07', 'Van 2', 'Driver B', '7AM', '9AM'],
    [' store ', ' DELIVERY\n  DATE ', 'van', ' Driver ', 'pick-up\n time', 'delivery  time', 'MISSING UNITS'],
    ['Synthetic Store', '2026-12-07', 'Van 1', 'Driver A', '7AM', '9AM', 5],
    ['Another store', '2026-12-08', '', 'Driver B', '', '', 2]
  ], now);
  assert.deepEqual(reordered.assignments[0], original.assignments[0]);
  assert.deepEqual(reordered.assignments[1], { date: '2026-12-08', driver: 'Driver B',
    departureTime: '', van: '', stops: [{ name: 'Another store', time: '' }] });
});

test('delivery import rejects missing and ambiguous exact headers', () => {
  for (const index of [0, 15, 16, 17, 18, 19]) {
    const missing = header.slice();
    missing[index] = 'UNRELATED ' + header[index];
    assert.throws(() => parseDeliveryAssignments([missing]), error =>
      error.message.includes('Missing delivery headers: ' + header[index]));
    assert.throws(() => parseDeliveryAssignments([[...header, header[index]]]), error =>
      error.message.includes('Ambiguous delivery headers: ' + header[index]));
  }
  assert.throws(() => parseDeliveryAssignments([[...header, ' driver ']]), /Ambiguous delivery headers: DRIVERS/);
  assert.throws(() => parseDeliveryAssignments([header, [...header].reverse()]), /different column mappings/);
});

test('delivery import groups today and all future Central calendar days by driver and keeps every stop', () => {
  const rows = [
    row('STORE', 'DELIVERY DATE', 'PICK-UP TIME', 'DELIVERY TIME', 'DRIVERS', 'VAN'),
    row('First stop', new Date('2026-12-06'), '7:30AM', '9AM', 'Driver A', 'Van 1'),
    row('Second stop', '12/6/2026', '7:30 am', '12PM', ' driver  a ', 'Van 1'),
    row('Third stop', '2026-12-06', '8AM', '1:30PM', 'Driver A', 'Van 2'),
    row('Fourth stop', '2026-12-06', '', 0.625, 'Driver A', ''),
    row('Fifth stop', '2026-12-06', '', '16:00', 'Driver A', ''),
    row('Another route', '2026-12-06', 0.25, '11AM', 'Driver B', 'Van 2'),
    row('Next day route', 46363, '8AM', '9:30 AM', 'Driver A', 'Van 3'),
    row('Unassigned', '2026-12-07', '8AM', '9AM', null, 'Van 3'),
    row('Later route', '2026-12-08', '8AM', '9AM', 'Driver C', 'Van 3'),
    row('Past route', '2026-12-05', '8AM', '9AM', 'Driver C', 'Van 3')
  ];
  // In Chicago this is still December 6.
  const result = parseDeliveryAssignments(rows, new Date('2026-12-07T02:00:00Z'));
  assert.equal(result.today, '2026-12-06');
  assert.equal(result.tomorrow, '2026-12-07');
  assert.equal(result.missingDriver, 1);
  assert.equal(result.conflictingDetails, 1);
  assert.deepEqual(result.assignments.map(({ date, driver, departureTime, van }) => [date, driver, departureTime, van]), [
    ['2026-12-06', 'Driver A', '07:30', 'Van 1'],
    ['2026-12-06', 'Driver B', '06:00', 'Van 2'],
    ['2026-12-07', 'Driver A', '08:00', 'Van 3'],
    ['2026-12-08', 'Driver C', '08:00', 'Van 3']
  ]);
  assert.deepEqual(result.assignments[0].stops.map(({ time }) => time), ['09:00', '12:00', '13:30', '15:00', '16:00']);
});

test('replacement imports preserve past cards and replace every current and future date', async () => {
  const { DatabaseSync } = require('node:sqlite');
  const { initialize, register } = require('../server/delivery-assignments');
  const db = new DatabaseSync(':memory:');
  try {
    const runSql = async (sql, args = []) => db.prepare(sql).run(...args);
    await initialize(runSql);
    const routes = new Map();
    let now = new Date('2026-12-07T15:00:00Z');
    const notified = [];
    let workbook = [
      header, row('Monday stop', '2026-12-07', '8AM', '9AM', 'Driver A', 'Van 1'),
      row('Old Tuesday', '2026-12-08', '9AM', '10AM', 'Driver A', 'Van 1'),
      row('Old Friday', '2026-12-11', '9AM', '10AM', 'Driver B', 'Van 2')
    ];
    register({
      get(path, handler) { routes.set('GET ' + path, handler); },
      post(path, ...handlers) { routes.set('POST ' + path, handlers.at(-1)); }
    }, {
      raw: () => {}, readWorkbook: async () => workbook, runSql,
      getSql: async (sql, args) => db.prepare(sql).get(...args),
      allSql: async (sql, args) => db.prepare(sql).all(...args),
      clock: () => now,
      cardsAdded: cards => notified.push(...cards),
      withTransaction: async callback => {
        db.exec('BEGIN');
        try {
          const result = await callback();
          db.exec('COMMIT');
          return result;
        } catch (error) { db.exec('ROLLBACK'); throw error; }
      }
    });
    async function call(route, body, expected = 200) {
      let result;
      let status = 200;
      await routes.get(route)({ body }, {
        set() { return this; },
        status(code) { status = code; return this; },
        json(data) { result = data; }
      });
      assert.equal(status, expected, result?.message);
      return result;
    }
    const upload = () => call('POST /delivery-assignments/import', Buffer.from('test'));
    const first = await upload();
    assert.equal(first.importedCount, 3);
    assert.equal(notified.length, 3);
    const repeated = await upload();
    assert.equal(notified.length, 3);
    const saved = await call('POST /delivery-assignments/card', { ...repeated.assignments[0], swag: true });
    assert.equal(saved.revision, 2);
    assert.equal(notified.length, 3);
    now = new Date('2026-12-08T15:00:00Z');
    assert.equal((await call('GET /delivery-assignments')).today, '2026-12-08');
    workbook = [header, row('Past revision from workbook', '2026-12-07', '8AM', '9AM', 'New driver', 'Van 3'),
      row('New Tuesday', '2026-12-08', '10AM', '11AM', 'New driver', 'Van 3')];
    const second = await upload();
    assert.deepEqual(notified.map(card => card.stops[0].name), ['Monday stop', 'Old Tuesday', 'Old Friday', 'New Tuesday']);
    assert.deepEqual(second.assignments.map(card => [card.date, card.stops[0].name, card.swag]), [
      ['2026-12-07', 'Monday stop', true], ['2026-12-08', 'New Tuesday', undefined]
    ]);
    await call('POST /delivery-assignments/card', first.assignments[1], 409);
    const preserved = await call('GET /delivery-assignments');
    for (const invalid of [
      [row('Invalid sheet contents', null)],
      [[...header, 'DRIVER']],
      [header],
      [header, row('Past delivery', '2026-12-07', '8AM', '9AM', 'Driver A', 'Van 1')],
      [header, row('No driver', '2026-12-08', '8AM', '9AM', '', 'Van 1')]
    ]) {
      workbook = invalid;
      const rejected = await call('POST /delivery-assignments/import', Buffer.from('test'), 400);
      assert.match(rejected.message, /Existing assignments were preserved/);
      assert.deepEqual(await call('GET /delivery-assignments'), preserved);
      assert.equal(notified.length, 4);
    }
    const manual = await call('POST /delivery-assignments/card', {
      date: '2026-12-09', driver: 'Manual driver', stops: [{ name: 'Manual stop', time: '09:00' }]
    });
    assert.equal(notified.at(-1).id, manual.id);
    assert.equal(notified.at(-1).stops[0].name, 'Manual stop');
  } finally {
    db.close();
  }
});
