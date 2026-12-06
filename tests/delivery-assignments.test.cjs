const { test } = require('node:test');
const assert = require('node:assert/strict');
const { parseDeliveryAssignments } = require('../server/delivery-assignments');

function row(name, date, departure, time, driver, van) {
  const cells = Array(21).fill('ignored');
  cells[0] = name;
  cells.splice(15, 5, date, departure, time, driver, van);
  return cells;
}

test('delivery import groups both Central calendar days by driver and keeps every stop', () => {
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
    row('Out of range', '2026-12-08', '8AM', '9AM', 'Driver C', 'Van 3')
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
    ['2026-12-07', 'Driver A', '08:00', 'Van 3']
  ]);
  assert.deepEqual(result.assignments[0].stops.map(({ time }) => time), ['09:00', '12:00', '13:30', '15:00', '16:00']);
});
