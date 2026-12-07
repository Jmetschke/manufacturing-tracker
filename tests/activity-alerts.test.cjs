const { test } = require('node:test');
const assert = require('node:assert/strict');
const { createActivityAlerts, types } = require('../server/activity-alerts');
const { KEYS } = require('../server/batch-checklist');

test('activity digests use Central time, active working batches, and daily keys', async () => {
  const complete = Object.fromEntries(KEYS.map(key => [key, true]));
  const calendar = new Map([
    ['2026-11-27', { batchHijnx: [{ item: 'Yellow batch' }, { item: 'Complete batch', checklist: complete }], batchSb: [] }],
    ['2026-11-24', { batchHijnx: [], batchSb: ['Orange batch'] }],
    ['2026-11-20', { batchHijnx: [], batchSb: ['Red batch'] }],
    ['2026-12-04', { batchHijnx: [{ item: 'Scheduled batch', units: 24 }], batchSb: [] }]
  ]);
  const alerts = new Map();
  const options = new Set([types.age, types.tomorrow, types.expiry, types.audit]);
  const jobs = createActivityAlerts({
    calendarStore: { read: async date => calendar.has(date) ? { tasks: calendar.get(date) } : null },
    parseSchedule: tasks => tasks,
    subscribed: async () => options,
    allSql: async (query, params) => {
      assert.match(query, /i\.archived = 0/);
      assert.deepEqual(params, ['2026-12-03', '2026-12-10']);
      return [{ item: 'Sugar', location: 'Kitchen', expiration: '2026-12-04', lot: '123' }];
    },
    publish: async alert => {
      assert.equal(alerts.has(alert.event_key), false);
      alerts.set(alert.event_key, alert);
    },
    wasPublished: async key => alerts.has(key)
  });
  await jobs.check(new Date('2026-12-03T12:59:00Z'));
  assert.equal(alerts.size, 0);
  await jobs.check(new Date('2026-12-03T13:00:00Z'));
  assert.equal(alerts.size, 2);
  const ages = alerts.get('daily_batch_age:2026-12-03').message;
  for (const color of ['green to yellow', 'yellow to orange', 'orange to red']) assert.ok(ages.includes(color));
  assert.ok(!ages.includes('Complete batch'));
  assert.match(alerts.get('bulk_expiration:2026-12-03').message, /Sugar · Kitchen · 2026-12-04 · Lot 123/);
  await jobs.check(new Date('2026-12-03T20:59:00Z'));
  assert.equal(alerts.size, 2);
  await jobs.check(new Date('2026-12-03T21:00:00Z'));
  assert.match(alerts.get('schedule_tomorrow:2026-12-03').message, /2026-12-04.*\nHijnx · Scheduled batch · 24 units/);
  await jobs.check(new Date('2026-12-04T00:00:00Z'));
  assert.equal(alerts.size, 3);

  const audit = { id: 5, scope_name: 'Kitchen', finding_count: 0, instance_count: 3 };
  await jobs.auditSaved(audit);
  assert.equal(alerts.size, 3);
  options.delete(types.audit);
  await jobs.auditSaved({ ...audit, finding_count: 1 });
  assert.equal(alerts.size, 3);
  options.add(types.audit);
  await jobs.auditSaved({ ...audit, finding_count: 1 });
  const alert = alerts.get('bulk_audit_findings:5');
  assert.equal(alert.related_record_id, 5);
  assert.match(alert.message, /Kitchen has 1 findings across 3 audited instances/);
});

test('delivery alerts include drivers and stops and send one next-day digest after 3 PM Central', async () => {
  const cards = [
    { id: 1, date: '2026-12-08', driver: 'Driver A', van: 'Van A', departureTime: '07:30',
      stops: [{ name: 'First Dispo', time: '09:00' }, { name: 'Second Dispo', time: '11:00' }] },
    { id: 2, date: '2026-12-08', driver: 'Driver B', stops: [{ name: 'Third Dispo' }] }
  ];
  const sent = new Map();
  const enabled = new Set();
  const jobs = createActivityAlerts({
    allSql: async (sql, args) => {
      assert.match(sql, /WHERE delivery_date = \?/);
      assert.deepEqual(args, ['2026-12-08']);
      return cards.map(card => ({ card: JSON.stringify(card) }));
    },
    subscribed: async () => enabled,
    publish: async alert => {
      assert.equal(sent.has(alert.event_key), false);
      sent.set(alert.event_key, alert);
    },
    wasPublished: async key => sent.has(key)
  });
  await jobs.deliveryCardsAdded(cards);
  assert.equal(sent.size, 0);
  enabled.add(types.deliveryAdded);
  await jobs.deliveryCardsAdded(cards);
  const added = sent.get('delivery_assignment_added:1');
  assert.equal(added.related_record_id, 1);
  for (const value of ['Driver A', 'Van A', '07:30', 'First Dispo', 'Second Dispo']) assert.ok(added.message.includes(value));
  enabled.add(types.deliveryTomorrow);
  await jobs.check(new Date('2026-12-07T20:59:00Z'));
  assert.equal(sent.size, 2);
  await jobs.check(new Date('2026-12-07T21:00:00Z'));
  await jobs.check(new Date('2026-12-07T22:00:00Z'));
  assert.equal(sent.size, 3);
  const digest = sent.get('delivery_assignments_tomorrow:2026-12-07');
  for (const value of ['2026-12-08', 'Driver A', 'Driver B', 'First Dispo', 'Second Dispo', 'Third Dispo']) {
    assert.ok(digest.message.includes(value));
  }
});
