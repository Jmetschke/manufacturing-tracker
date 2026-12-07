const { getBatchAge } = require('../public/batch-priority');
const { KEYS } = require('./batch-checklist');
const centralClock = new Intl.DateTimeFormat('en-CA', {
  timeZone: 'America/Chicago', year: 'numeric', month: '2-digit', day: '2-digit',
  hour: '2-digit', hourCycle: 'h23'
});

const types = {
  age: 'daily_batch_age',
  tomorrow: 'schedule_tomorrow',
  expiry: 'bulk_expiration',
  audit: 'bulk_audit_findings',
  deliveryAdded: 'delivery_assignment_added',
  deliveryTomorrow: 'delivery_assignments_tomorrow'
};

function offset(date, days) {
  const day = new Date(date + 'T00:00:00Z');
  day.setUTCDate(day.getUTCDate() + days);
  return day.toISOString().slice(0, 10);
}

function batches(row, parseSchedule) {
  if (!row) return [];
  const schedule = parseSchedule(row.tasks);
  return [['Hijnx', schedule.batchHijnx], ['SB', schedule.batchSb]].flatMap(([company, items]) =>
    items.flatMap(batch => {
      const item = String(typeof batch === 'string' ? batch : batch?.item || '').trim();
      return item ? [{ item, company, units: batch.units, checklist: batch.checklist }] : [];
    }));
}

function batchLine(batch) {
  return `${batch.company} · ${batch.item}${Number(batch.units) > 0 ? ' · ' + batch.units + ' units' : ''}`;
}

function deliveryLines(card) {
  const details = [card.driver, card.van && 'Van ' + card.van, card.departureTime && 'Departs ' + card.departureTime];
  return [details.filter(Boolean).join(' · '),
    ...card.stops.filter(stop => stop.name).map(stop => `• ${stop.name}${stop.time ? ' · ' + stop.time : ''}`)];
}

function createActivityAlerts({ calendarStore, allSql, parseSchedule, subscribed, publish, wasPublished }) {
  async function publishDaily(type, day, load) {
    const eventKey = type + ':' + day;
    if (await wasPublished(eventKey)) return;
    const alert = await load();
    if (alert) await publish({ ...alert, type, event_key: eventKey });
  }

  async function check(now = new Date()) {
    const parts = Object.fromEntries(centralClock.formatToParts(now).map(part => [part.type, part.value]));
    const day = `${parts.year}-${parts.month}-${parts.day}`;
    const hour = Number(parts.hour);
    if (hour < 7) return;
    const enabled = await subscribed();
    const jobs = [];
    if (enabled.has(types.age)) jobs.push(publishDaily(types.age, day, async () => {
      const dates = [6, 9, 13].map(age => offset(day, -age));
      const rows = await Promise.all(dates.map(date => calendarStore.read(date)));
      const changes = rows.flatMap((row, index) => {
        const color = getBatchAge(dates[index], day).color;
        const from = getBatchAge(dates[index], offset(day, -1)).color;
        return batches(row, parseSchedule).filter(batch => !KEYS.every(key => batch.checklist?.[key]))
          .map(batch => `${batchLine(batch)} · ${dates[index]} · ${from} to ${color}`);
      });
      return changes.length ? {
        title: 'Daily Report · Batch age changed',
        message: [`${changes.length} working batches changed age color on ${day}.`, ...changes].join('\n')
      } : null;
    }));
    if (enabled.has(types.expiry)) jobs.push(publishDaily(types.expiry, day, async () => {
      const through = offset(day, 7);
      const items = await allSql(`SELECT d.name AS item, l.name AS location, i.expiration, i.lot
        FROM bulk_instances i JOIN bulk_definitions d ON d.id = i.definition_id
        JOIN bulk_locations l ON l.id = i.location_id
        WHERE i.archived = 0 AND i.expiration >= ? AND i.expiration <= ?
        ORDER BY i.expiration, d.name, l.name, i.id`, [day, through]);
      return items.length ? {
        title: 'Bulk Inventory · Upcoming expirations',
        message: [`${items.length} active inventory instances expire from ${day} through ${through}.`,
          ...items.map(item => `${item.item} · ${item.location} · ${item.expiration}${item.lot ? ' · Lot ' + item.lot : ''}`)].join('\n')
      } : null;
    }));
    if (hour >= 15 && enabled.has(types.tomorrow)) jobs.push(publishDaily(types.tomorrow, day, async () => {
      const tomorrow = offset(day, 1);
      const planned = batches(await calendarStore.read(tomorrow), parseSchedule);
      return planned.length ? {
        title: 'Calendar & Schedule · Tomorrow’s batches',
        message: [`${planned.length} production batches scheduled for ${tomorrow}.`, ...planned.map(batchLine)].join('\n')
      } : null;
    }));
    if (hour >= 15 && enabled.has(types.deliveryTomorrow)) jobs.push(publishDaily(types.deliveryTomorrow, day, async () => {
      const tomorrow = offset(day, 1);
      const rows = await allSql('SELECT card FROM delivery_assignments WHERE delivery_date = ? ORDER BY id', [tomorrow]);
      return rows.length ? {
        title: 'Delivery Assignments · Tomorrow’s deliveries',
        message: [`Delivery schedule for ${tomorrow} (Central Time)`,
          ...rows.map(row => deliveryLines(JSON.parse(row.card)).join('\n'))].join('\n\n')
      } : null;
    }));
    const results = await Promise.allSettled(jobs);
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('; '));
  }

  async function auditSaved({ id, scope_name, finding_count, instance_count }) {
    if (!finding_count || !(await subscribed()).has(types.audit)) return;
    await publish({
      type: types.audit, event_key: types.audit + ':' + id, related_record_id: id,
      title: 'Bulk Inventory · Audit findings',
      message: `${scope_name} has ${finding_count} findings across ${instance_count} audited instances. Open Bulk Inventory Locations → Audit → Recent Audits to review audit #${id}.`
    });
  }

  async function deliveryCardsAdded(cards) {
    if (!cards.length || !(await subscribed()).has(types.deliveryAdded)) return;
    const results = await Promise.allSettled(cards.map(card => publish({
      type: types.deliveryAdded,
      event_key: types.deliveryAdded + ':' + card.id,
      related_record_id: card.id,
      title: 'Delivery Assignments · New delivery card',
      message: [`Delivery on ${card.date} (Central Time)`, ...deliveryLines(card)].join('\n')
    })));
    const failures = results.filter(result => result.status === 'rejected').map(result => result.reason);
    if (failures.length) throw new AggregateError(failures, failures.map(error => error.message).join('; '));
  }

  return { check, auditSaved, deliveryCardsAdded };
}

module.exports = { createActivityAlerts, types };
